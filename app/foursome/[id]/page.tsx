'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { strokesPerHole, relativeStrokesPerHole, strokesFromCount, vegasHole, formatVsPar, DEFAULT_PARS, DEFAULT_HANDICAPS } from '@/lib/scoring'

interface Props { params: { id: string } }

export default function FoursomePage({ params }: Props) {
  const { id } = params
  const [foursome, setFoursome] = useState<any>(null)
  const [players, setPlayers] = useState<any[]>([])
  const [round, setRound] = useState<any>(null)
  const [ctpResults, setCtpResults] = useState<Record<number, number>>({})
  const [savingCtp, setSavingCtp] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [expandedHole, setExpandedHole] = useState<number | null>(null)
  const [strokeOverrides, setStrokeOverrides] = useState<Record<string, number>>({})
  const [teamScores, setTeamScores] = useState<Record<string, number>>({}) // key: `${team}-${hole}`
  const [savingTeamScore, setSavingTeamScore] = useState<string | null>(null)
  const [coinFlips, setCoinFlips] = useState<Record<string, 'H' | 'T'>>({}) // key: `${hole}-${playerId}`
  const [savingFlip, setSavingFlip] = useState<string | null>(null)
  const [htDoubles, setHtDoubles] = useState<Record<number, number>>({}) // hole -> # of all-same doublings

  async function load() {
    const [{ data: fs }, { data: rawPlayers }] = await Promise.all([
      supabase.from('foursomes').select('*').eq('id', id).single(),
      supabase.from('players').select('*').eq('foursome_id', id).order('vegas_team'),
    ])
    if (!fs || !rawPlayers) { setLoading(false); return }
    setFoursome(fs)

    const { data: r } = await supabase.from('rounds').select('*').eq('id', fs.round_id).single()
    setRound(r)

    const playerIds = rawPlayers.map((p: any) => p.id)
    const [{ data: rawScores }, { data: ctpData }, { data: tsData }, { data: flipData }, { data: dblData }] = await Promise.all([
      supabase.from('scores').select('*').in('player_id', playerIds),
      supabase.from('ctp_results').select('*').eq('foursome_id', id),
      supabase.from('team_scores').select('*').eq('foursome_id', id),
      supabase.from('coin_flips').select('*').eq('foursome_id', id),
      supabase.from('ht_doubles').select('*').eq('foursome_id', id),
    ])

    const dblMap: Record<number, number> = {}
    ;(dblData ?? []).forEach((d: any) => { dblMap[d.hole_number] = d.doubles })
    setHtDoubles(dblMap)

    const tsMap: Record<string, number> = {}
    ;(tsData ?? []).forEach((ts: any) => { tsMap[`${ts.team_number}-${ts.hole_number}`] = ts.gross_score })
    setTeamScores(tsMap)

    const flipMap: Record<string, 'H' | 'T'> = {}
    ;(flipData ?? []).forEach((f: any) => { flipMap[`${f.hole_number}-${f.player_id}`] = f.side })
    setCoinFlips(flipMap)
    const scores = (rawScores ?? []) as any[]

    const ctpMap: Record<number, number> = {}
    ;(ctpData ?? []).forEach((c: any) => { ctpMap[c.hole_number] = c.winning_team })
    setCtpResults(ctpMap)

    const enriched = rawPlayers.map((p: any) => {
      const scoreMap: Record<number, number> = {}
      scores.filter(s => s.player_id === p.id).forEach(s => { scoreMap[s.hole_number] = s.gross_score })
      return { ...p, scores: scoreMap }
    })
    setPlayers(enriched)
    setLoading(false)
  }

  useEffect(() => {
    load()
    const channel = supabase
      .channel(`foursome-${id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'scores' }, load)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ctp_results' }, load)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'team_scores' }, load)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'coin_flips' }, load)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ht_doubles' }, load)
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [id])

  async function saveCtp(hole: number, team: number) {
    setSavingCtp(hole)
    if (ctpResults[hole] === team) {
      // Toggle off
      await supabase.from('ctp_results').delete().eq('foursome_id', id).eq('hole_number', hole)
      setCtpResults(prev => { const n = { ...prev }; delete n[hole]; return n })
    } else {
      await supabase.from('ctp_results').upsert(
        { foursome_id: id, hole_number: hole, winning_team: team },
        { onConflict: 'foursome_id,hole_number' }
      )
      setCtpResults(prev => ({ ...prev, [hole]: team }))
    }
    setSavingCtp(null)
  }

  async function saveTeamScore(team: number, hole: number, score: number) {
    const key = `${team}-${hole}`
    setSavingTeamScore(key)
    const existing = teamScores[key]
    if (existing === score) {
      await supabase.from('team_scores').delete().eq('foursome_id', id).eq('team_number', team).eq('hole_number', hole)
      setTeamScores(prev => { const n = { ...prev }; delete n[key]; return n })
    } else {
      await supabase.from('team_scores').upsert(
        { foursome_id: id, team_number: team, hole_number: hole, gross_score: score },
        { onConflict: 'foursome_id,team_number,hole_number' }
      )
      setTeamScores(prev => ({ ...prev, [key]: score }))
    }
    setSavingTeamScore(null)
  }

  // Cycle a player's coin on a hole: unset → H → T → H → T …
  async function cycleCoinFlip(hole: number, playerId: string) {
    const key = `${hole}-${playerId}`
    setSavingFlip(key)
    const current = coinFlips[key]
    const next: 'H' | 'T' = current === 'H' ? 'T' : 'H'
    await supabase.from('coin_flips').upsert(
      { foursome_id: id, hole_number: hole, player_id: playerId, side: next },
      { onConflict: 'foursome_id,hole_number,player_id' }
    )
    setCoinFlips(prev => ({ ...prev, [key]: next }))
    setSavingFlip(null)
  }

  async function clearCoinFlip(hole: number, playerId: string) {
    const key = `${hole}-${playerId}`
    await supabase.from('coin_flips').delete().eq('foursome_id', id).eq('hole_number', hole).eq('player_id', playerId)
    setCoinFlips(prev => { const n = { ...prev }; delete n[key]; return n })
  }

  // All four flipped the same side: double this hole, then clear flips so the group re-flips for teams.
  async function doubleAndReflip(hole: number, playerIds: string[]) {
    const next = (htDoubles[hole] ?? 0) + 1
    await supabase.from('ht_doubles').upsert(
      { foursome_id: id, hole_number: hole, doubles: next },
      { onConflict: 'foursome_id,hole_number' }
    )
    await supabase.from('coin_flips').delete().eq('foursome_id', id).eq('hole_number', hole)
    setHtDoubles(prev => ({ ...prev, [hole]: next }))
    setCoinFlips(prev => {
      const n = { ...prev }
      playerIds.forEach(pid => delete n[`${hole}-${pid}`])
      return n
    })
  }

  async function resetDoubles(hole: number) {
    await supabase.from('ht_doubles').delete().eq('foursome_id', id).eq('hole_number', hole)
    setHtDoubles(prev => { const n = { ...prev }; delete n[hole]; return n })
  }

  if (loading) return <p className="text-center text-gray-400 mt-12">Loading...</p>
  if (!foursome) return <p className="text-center text-gray-400 mt-12">Group not found.</p>

  const holePars      = round?.hole_pars      ?? DEFAULT_PARS
  const holeHandicaps = round?.hole_handicaps ?? DEFAULT_HANDICAPS
  const gameType      = foursome.game_type    ?? round?.game_type ?? 'vegas'
  const isSkins       = gameType === 'skins_gross' || gameType === 'skins_net'
  const skinsUseNet   = gameType === 'skins_net'
  const isHeadsTails  = gameType === 'heads_tails'
  const isIndividual  = isSkins || isHeadsTails
  const stakes        = foursome.stakes       ?? round?.stakes    ?? 1
  const ctpStakes     = foursome.ctp_stakes   ?? 1
  const useHandicaps  = foursome.use_handicaps !== false

  const slope = round?.slope ?? 125

  function getStrokesForPlayer(p: any, minHcp: number): Record<number, number> {
    if (!useHandicaps) return strokesFromCount(p.manual_strokes ?? 0, holeHandicaps)
    // If manual_strokes is explicitly set, use it as an override
    if (p.manual_strokes != null) return strokesFromCount(p.manual_strokes, holeHandicaps)
    return relativeStrokesPerHole(p.handicap_index, minHcp, holeHandicaps, slope)
  }

  function getFullStrokesForPlayer(p: any): Record<number, number> {
    if (!useHandicaps) return strokesFromCount(p.manual_strokes ?? 0, holeHandicaps)
    return strokesPerHole(p.handicap_index, holeHandicaps, slope)
  }

  const team1 = players.filter(p => p.vegas_team === 1)
  const team2 = players.filter(p => p.vegas_team === 2)

  // Vegas calculation
  let t1VegasPoints = 0, t2VegasPoints = 0
  const vegasRows: any[] = []

  if (gameType === 'vegas') {
    const allPlayers = [...team1, ...team2]
    const minHcp = useHandicaps && allPlayers.length > 0
      ? Math.min(...allPlayers.map(p => p.handicap_index))
      : 0

    for (let i = 0; i < 18; i++) {
      const hole = i + 1
      const par = holePars[i] ?? 4
      const t1HasScores = team1.length === 2 && team1.every(p => p.scores[hole] !== undefined)
      const t2HasScores = team2.length === 2 && team2.every(p => p.scores[hole] !== undefined)
      if (t1HasScores && t2HasScores) {
        const t1Net = team1.map(p => {
          const strokes = getStrokesForPlayer(p, minHcp)
          return (p.scores[hole] as number) - (strokes[hole] ?? 0)
        }) as [number, number]
        const t2Net = team2.map(p => {
          const strokes = getStrokesForPlayer(p, minHcp)
          return (p.scores[hole] as number) - (strokes[hole] ?? 0)
        }) as [number, number]
        const t1Gross = team1.map(p => p.scores[hole] as number) as [number, number]
        const t2Gross = team2.map(p => p.scores[hole] as number) as [number, number]
        const result = vegasHole(t1Net, t2Net, par, t1Gross, t2Gross)
        if (result.winner === 1) t1VegasPoints += result.points
        if (result.winner === 2) t2VegasPoints += result.points
        vegasRows.push({ hole, par, ...result })
      }
    }
  }

  // Skins calculation
  const skinsRows: { hole: number; par: number; winner: any | null; tied: boolean; pot: number; scores: { player: any; gross: number; net: number; stroke: number }[] }[] = []
  const skinsCounts: Record<string, number> = {}
  if (isSkins) {
    let carryover = 0
    for (let i = 0; i < 18; i++) {
      const hole = i + 1
      const par = holePars[i] ?? 4
      const allHaveScores = players.every(p => p.scores[hole] !== undefined)
      if (!allHaveScores) {
        skinsRows.push({ hole, par, winner: null, tied: false, pot: 1 + carryover, scores: [] })
        continue
      }
      const holeScores = players.map(p => {
        const strokes = skinsUseNet ? strokesPerHole(p.handicap_index, holeHandicaps)[hole] ?? 0 : 0
        const gross = p.scores[hole] as number
        return { player: p, gross, net: gross - strokes, stroke: strokes }
      })
      const competing = holeScores.map(s => skinsUseNet ? s.net : s.gross)
      const best = Math.min(...competing)
      const winners = holeScores.filter((_, j) => competing[j] === best)
      const pot = 1 + carryover
      if (winners.length === 1) {
        const w = winners[0]
        skinsCounts[w.player.id] = (skinsCounts[w.player.id] ?? 0) + pot
        skinsRows.push({ hole, par, winner: w.player, tied: false, pot, scores: holeScores })
        carryover = 0
      } else {
        skinsRows.push({ hole, par, winner: null, tied: true, pot, scores: holeScores })
        carryover = pot
      }
    }
  }
  const totalSkinsPlayed = skinsRows.filter(r => r.winner || r.tied).length
  const lastPlayedRow = [...skinsRows].reverse().find(r => r.scores.length > 0)
  const remainingCarryover = lastPlayedRow?.tied ? lastPlayedRow.pot : 0

  // Heads & Tails calculation
  // Each hole: coin flips form teams, lowest net wins, payouts are zero-sum.
  // Ties carry (stake +1 unit each). All four same side → hole doubles and the group re-flips.
  type HTRow = {
    hole: number; par: number; status: 'pending' | 'reflip' | 'tied' | 'done'
    format: string; stakeUnits: number; doubles: number; holeStake: number; summary: string
    payouts: Record<string, number> // playerId -> $ this hole
    detail: { player: any; side: 'H' | 'T'; net: number }[]
  }
  const htRows: HTRow[] = []
  const htTotals: Record<string, number> = {}
  if (isHeadsTails) {
    players.forEach(p => { htTotals[p.id] = 0 })
    let carryUnits = 0 // extra units carried from ties
    for (let i = 0; i < 18; i++) {
      const hole = i + 1
      const par = holePars[i] ?? 4
      const doubles = htDoubles[hole] ?? 0
      const stakeUnits = carryUnits + 1
      const holeStake = stakes * stakeUnits * Math.pow(2, doubles) // carryover units × doubling
      const allScored = players.length === 4 && players.every(p => p.scores[hole] !== undefined)
      const allFlipped = players.length === 4 && players.every(p => coinFlips[`${hole}-${p.id}`])

      const detail = players.map(p => {
        const strokes = strokesPerHole(p.handicap_index, holeHandicaps)[hole] ?? 0
        const scored = p.scores[hole] !== undefined
        return { player: p, side: coinFlips[`${hole}-${p.id}`] as 'H' | 'T', net: scored ? (p.scores[hole] as number) - strokes : NaN }
      })
      const heads = detail.filter(d => d.side === 'H')
      const tails = detail.filter(d => d.side === 'T')

      // All four same side → double and re-flip (resolved once they re-enter mixed flips).
      if (allFlipped && (heads.length === 4 || tails.length === 4)) {
        htRows.push({ hole, par, status: 'reflip', format: 'all same', stakeUnits, doubles, holeStake, summary: `All ${heads.length === 4 ? 'Heads' : 'Tails'}! Double & flip again`, payouts: {}, detail })
        continue
      }
      if (!allScored || !allFlipped) {
        htRows.push({ hole, par, status: 'pending', format: '', stakeUnits, doubles, holeStake, summary: '', payouts: {}, detail: [] })
        continue
      }

      const stake = holeStake
      const payouts: Record<string, number> = {}
      let status: 'tied' | 'done' = 'done'
      let format = '', summary = ''
      const bestNet = (arr: typeof detail) => Math.min(...arr.map(d => d.net))

      if (heads.length === 2 && tails.length === 2) {
        format = '2v2'
        const hBest = bestNet(heads), tBest = bestNet(tails)
        if (hBest === tBest) { status = 'tied'; summary = `Tied ${hBest}–${tBest} — carries over` }
        else {
          const winners = hBest < tBest ? heads : tails
          const losers = hBest < tBest ? tails : heads
          winners.forEach(d => payouts[d.player.id] = stake)
          losers.forEach(d => payouts[d.player.id] = -stake)
          summary = `${hBest < tBest ? 'Heads' : 'Tails'} win ${Math.min(hBest, tBest)}–${Math.max(hBest, tBest)}`
        }
      } else {
        format = '3v1'
        const solo = heads.length === 1 ? heads[0] : tails[0]
        const trio = heads.length === 1 ? tails : heads
        const trioBest = bestNet(trio)
        const soloAdj = solo.net - 0.5 // half-stroke advantage; guarantees no tie
        if (soloAdj < trioBest) {
          payouts[solo.player.id] = stake * 3
          trio.forEach(d => payouts[d.player.id] = -stake)
          summary = `${solo.player.name.split(' ')[0]} solo wins (${solo.net}−½ vs ${trioBest})`
        } else {
          payouts[solo.player.id] = -stake * 3
          trio.forEach(d => payouts[d.player.id] = stake)
          summary = `Trio wins ${trioBest} vs ${solo.net}−½`
        }
      }

      if (status === 'tied') carryUnits = stakeUnits
      else { carryUnits = 0; Object.entries(payouts).forEach(([pid, amt]) => { htTotals[pid] += amt }) }
      htRows.push({ hole, par, status, format, stakeUnits, doubles, holeStake, summary, payouts, detail })
    }
  }
  const htLiveCarry = (() => {
    const lastPlayed = [...htRows].reverse().find(r => r.status === 'tied' || r.status === 'done')
    return lastPlayed?.status === 'tied' ? lastPlayed.stakeUnits : 0
  })()

  // CTP calculation
  const par3Holes = holePars.map((p, i) => p === 3 ? i + 1 : null).filter(Boolean) as number[]
  const t1CtpWins = par3Holes.filter(h => ctpResults[h] === 1).length
  const t2CtpWins = par3Holes.filter(h => ctpResults[h] === 2).length

  // Payout summary
  const t1VegasMoney = t1VegasPoints * stakes
  const t2VegasMoney = t2VegasPoints * stakes
  const t1CtpMoney   = t1CtpWins * ctpStakes
  const t2CtpMoney   = t2CtpWins * ctpStakes
  const t1Total      = t1VegasMoney + t1CtpMoney
  const t2Total      = t2VegasMoney + t2CtpMoney

  const vegasWinner  = t1VegasPoints > t2VegasPoints ? 1 : t2VegasPoints > t1VegasPoints ? 2 : 0
  const overallWinner = t1Total > t2Total ? 1 : t2Total > t1Total ? 2 : 0

  const teamUnbalanced = gameType === 'vegas' && (team1.length !== 2 || team2.length !== 2)

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Link href="/" className="text-gray-400 text-sm">← Leaderboard</Link>
        <h2 className="text-xl font-bold">Group {foursome.group_number}</h2>
        <span className="text-xs text-gray-500 ml-auto">
          {gameType === 'vegas' ? '🎰 Vegas' : gameType === 'scramble' ? '🤝 Scramble' : gameType === 'skins_gross' ? '🏆 Skins (Gross)' : gameType === 'skins_net' ? '🏆 Skins (Net)' : gameType === 'heads_tails' ? '🪙 Heads & Tails' : gameType === 'stroke' ? '🏌️ Stroke' : '⛳ No game'}
          {' · '}{useHandicaps ? 'Handicap' : 'Straight up'}
        </span>
      </div>

      {/* Team balance warning */}
      {teamUnbalanced && (
        <div className="bg-yellow-900 text-yellow-300 rounded-xl px-4 py-3 text-sm">
          ⚠️ Vegas requires 2 players per team. Teams are unbalanced — see admin to fix in Setup.
        </div>
      )}

      {/* Player cards — individual games (skins, heads & tails) */}
      {isIndividual && (
        <div className="grid grid-cols-2 gap-3">
          {players.map(p => {
            const holesPlayed = Object.keys(p.scores).length
            const usesNet = skinsUseNet || isHeadsTails
            const netStrokeHoles = usesNet
              ? Array.from({ length: 18 }, (_, i) => i + 1).filter(h => (strokesPerHole(p.handicap_index, holeHandicaps)[h] ?? 0) > 0)
              : []
            return (
              <div key={p.id} className="rounded-xl p-4 bg-gray-900 space-y-1">
                <p className="font-semibold text-sm">{p.name}</p>
                <p className="text-xs text-gray-400">{holesPlayed > 0 ? `Thru ${holesPlayed}` : 'Not started'}</p>
                {usesNet && netStrokeHoles.length > 0 && (
                  <p className="text-xs text-yellow-500">Strokes: {netStrokeHoles.join(', ')}</p>
                )}
                <Link href={`/score/${p.id}`} className="text-xs text-green-400 underline">Enter scores</Link>
              </div>
            )
          })}
        </div>
      )}

      {/* Team cards */}
      {!isIndividual && (
      <div className="grid grid-cols-2 gap-3">
        {[team1, team2].map((team, ti) => {
          const teamNum = ti + 1
          return (
            <div key={teamNum} className={`rounded-xl p-4 space-y-2 ${overallWinner === teamNum ? 'bg-green-900' : 'bg-gray-900'}`}>
              <p className="text-xs text-gray-400 uppercase tracking-wide">Team {teamNum}</p>
              {team.length === 0 && <p className="text-xs text-gray-600">No players yet</p>}
              {team.map(p => {
                const strokes = getFullStrokesForPlayer(p)
                const holesPlayed = Object.keys(p.scores).length
                const net = Object.entries(p.scores).reduce((sum, [hole, g]: any) => sum + g - (strokes[parseInt(hole)] ?? 0), 0)
                const parPlayed = Object.keys(p.scores).reduce((sum, h) => sum + (holePars[parseInt(h) - 1] ?? 4), 0)
                const allPlayers = [...team1, ...team2]
                const minHcp = useHandicaps && allPlayers.length > 0 ? Math.min(...allPlayers.map(q => q.handicap_index)) : 0
                const vegasStrokes = getStrokesForPlayer(p, minHcp)
                const vegasStrokeHoles = Array.from({ length: 18 }, (_, i) => i + 1).filter(h => vegasStrokes[h] > 0)
                return (
                  <div key={p.id}>
                    <p className="font-semibold text-sm">{p.name}</p>
                    <p className="text-xs text-gray-400">
                      {holesPlayed > 0 ? `Thru ${holesPlayed}` : 'Not started'}
                    </p>
                    {gameType === 'vegas' && vegasStrokeHoles.length > 0 && (
                      <p className="text-xs text-yellow-500 mt-0.5">Strokes: {vegasStrokeHoles.join(', ')}</p>
                    )}
                    {gameType === 'vegas' && vegasStrokeHoles.length === 0 && useHandicaps && (
                      <p className="text-xs text-gray-600 mt-0.5">No strokes (lowest hcp)</p>
                    )}
                    <Link href={`/score/${p.id}`} className="text-xs text-green-400 underline">Enter scores</Link>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
      )}

      {/* Scramble scorecard */}
      {gameType === 'scramble' && (() => {
        const is2v2 = team1.length > 0 && team2.length > 0
        const teams = is2v2 ? [1, 2] : [1]
        const totalPar = holePars.reduce((a, b) => a + b, 0)
        const teamTotals = teams.map(t => ({
          team: t,
          total: Array.from({ length: 18 }, (_, i) => teamScores[`${t}-${i + 1}`] ?? 0).reduce((a, b) => a + b, 0),
          holes: Array.from({ length: 18 }, (_, i) => teamScores[`${t}-${i + 1}`]).filter(Boolean).length,
        }))
        const parPlayed = (h: number) => holePars.slice(0, h).reduce((a, b) => a + b, 0)
        const scrambleWinner = is2v2
          ? (teamTotals[0].total < teamTotals[1].total && teamTotals[0].holes > 0 ? 1
            : teamTotals[1].total < teamTotals[0].total && teamTotals[1].holes > 0 ? 2 : 0)
          : 0

        return (
          <div className="space-y-4">
            {is2v2 && (
              <div className="grid grid-cols-2 gap-3">
                {teamTotals.map(({ team, total, holes }) => {
                  const pp = parPlayed(holes)
                  const diff = total - pp
                  return (
                    <div key={team} className={`rounded-xl p-4 text-center ${scrambleWinner === team ? 'bg-green-900' : 'bg-gray-900'}`}>
                      <p className={`text-xs uppercase mb-1 font-bold ${team === 1 ? 'text-green-400' : 'text-orange-400'}`}>Team {team}</p>
                      <p className="text-2xl font-bold">{total > 0 ? total : '—'}</p>
                      {holes > 0 && <p className={`text-sm font-semibold ${diff < 0 ? 'text-red-400' : diff === 0 ? 'text-gray-300' : 'text-blue-400'}`}>{diff === 0 ? 'E' : diff > 0 ? `+${diff}` : diff} · Thru {holes}</p>}
                    </div>
                  )
                })}
              </div>
            )}

            <div className="bg-gray-900 rounded-xl overflow-hidden">
              {Array.from({ length: 18 }, (_, i) => {
                const hole = i + 1
                const par = holePars[i] ?? 4
                const scoreOptions = Array.from({ length: 7 }, (_, j) => par - 1 + j).filter(s => s > 0)
                return (
                  <div key={hole} className={`px-4 py-2.5 border-b border-gray-800 last:border-0 ${i === 8 ? 'border-b-2 border-green-900' : ''}`}>
                    <div className="flex items-baseline gap-2 mb-1.5">
                      <span className="text-sm font-bold text-gray-300">Hole {hole}</span>
                      <span className="text-xs text-gray-600">par {par}</span>
                    </div>
                    <div className="space-y-1.5">
                      {teams.map(t => {
                        const key = `${t}-${hole}`
                        const current = teamScores[key]
                        return (
                          <div key={t} className="flex items-center gap-2">
                            {is2v2 && (
                              <span className={`w-14 shrink-0 text-xs font-bold ${t === 1 ? 'text-green-400' : 'text-orange-400'}`}>Team {t}</span>
                            )}
                            <div className="flex gap-1 flex-1">
                              {scoreOptions.map(s => (
                                <button
                                  key={s}
                                  onClick={() => saveTeamScore(t, hole, s)}
                                  disabled={savingTeamScore === key}
                                  className={`flex-1 h-9 rounded-lg text-xs font-bold transition ${
                                    current === s ? (s < par ? 'bg-red-600 text-white' : s === par ? 'bg-gray-500 text-white' : 'bg-blue-800 text-white')
                                    : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                                  }`}
                                >{s}</button>
                              ))}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>

            {is2v2 && scrambleWinner > 0 && (
              <div className="bg-green-900 rounded-xl px-4 py-3 text-center">
                <p className="text-green-300 font-bold">Team {scrambleWinner} wins! 🏆</p>
              </div>
            )}
          </div>
        )
      })()}

      {/* Skins scoreboard */}
      {isSkins && (
        <div className="space-y-4">
          {/* Skins tally per player */}
          <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${players.length}, 1fr)` }}>
            {players.map(p => {
              const skins = skinsCounts[p.id] ?? 0
              return (
                <div key={p.id} className={`rounded-xl p-3 text-center ${skins > 0 ? 'bg-yellow-900' : 'bg-gray-900'}`}>
                  <p className="text-xs text-gray-400 truncate">{p.name}</p>
                  <p className="text-2xl font-bold">{skins}</p>
                  <p className="text-xs text-gray-500">{skins === 1 ? 'skin' : 'skins'}</p>
                  <p className="text-xs text-green-400 font-semibold mt-1">${(skins * stakes).toFixed(0)}</p>
                </div>
              )
            })}
          </div>

          {remainingCarryover > 0 && (
            <div className="bg-orange-900 rounded-xl px-4 py-3 text-center">
              <p className="text-orange-300 font-bold text-sm">🔥 {remainingCarryover} skin{remainingCarryover > 1 ? 's' : ''} carrying over — next clean winner takes ${remainingCarryover * stakes}</p>
            </div>
          )}

          {/* Hole-by-hole table */}
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            <div className={`grid px-4 py-2 text-xs text-gray-500 uppercase border-b border-gray-800`}
              style={{ gridTemplateColumns: `2.5rem 1fr ${players.map(() => '3rem').join(' ')} 4rem` }}>
              <span>H</span>
              <span>Par</span>
              {players.map(p => <span key={p.id} className="text-center truncate">{p.name.split(' ')[0]}</span>)}
              <span className="text-right">Skin</span>
            </div>
            {skinsRows.filter(r => r.scores.length > 0).map(r => (
              <div key={r.hole}
                className={`grid px-4 py-2.5 border-b border-gray-800 last:border-0 items-center text-sm ${r.winner ? 'bg-yellow-950' : r.tied ? 'bg-gray-800' : ''}`}
                style={{ gridTemplateColumns: `2.5rem 1fr ${players.map(() => '3rem').join(' ')} 4rem` }}>
                <span className="text-gray-500 font-semibold">{r.hole}</span>
                <span className="text-gray-500 text-xs">p{r.par}</span>
                {players.map(p => {
                  const s = r.scores.find((x: any) => x.player.id === p.id)
                  if (!s) return <span key={p.id} className="text-center text-gray-600">–</span>
                  const score = skinsUseNet ? s.net : s.gross
                  const isWinner = r.winner?.id === p.id
                  const isBest = score === Math.min(...r.scores.map((x: any) => skinsUseNet ? x.net : x.gross))
                  return (
                    <span key={p.id} className={`text-center font-mono font-bold ${isWinner ? 'text-yellow-300' : isBest && r.tied ? 'text-orange-400' : 'text-gray-400'}`}>
                      {s.gross}{s.stroke > 0 && <sup className="text-green-500 text-[9px]">*</sup>}
                    </span>
                  )
                })}
                <span className="text-right text-xs">
                  {r.winner
                    ? <span className="text-yellow-400 font-bold">{r.winner.name.split(' ')[0]} {r.pot > 1 ? `(${r.pot})` : ''}</span>
                    : r.tied
                    ? <span className="text-orange-400">carry</span>
                    : ''}
                </span>
              </div>
            ))}
            {skinsRows.filter(r => r.scores.length === 0).length > 0 && (
              <p className="text-center text-gray-500 py-3 text-xs">
                {skinsRows.filter(r => r.scores.length === 0).length} holes pending
              </p>
            )}
          </div>
        </div>
      )}

      {/* Heads & Tails */}
      {isHeadsTails && (
        <div className="space-y-4">
          {players.length !== 4 && (
            <div className="bg-yellow-900 text-yellow-300 rounded-xl px-4 py-3 text-sm">
              ⚠️ Heads & Tails needs exactly 4 players in the group ({players.length} now).
            </div>
          )}

          {/* Running money per player */}
          <div className="grid grid-cols-4 gap-2">
            {players.map(p => {
              const bal = htTotals[p.id] ?? 0
              return (
                <div key={p.id} className={`rounded-xl p-3 text-center ${bal > 0 ? 'bg-green-900' : bal < 0 ? 'bg-red-950' : 'bg-gray-900'}`}>
                  <p className="text-xs text-gray-400 truncate">{p.name.split(' ')[0]}</p>
                  <p className={`text-lg font-bold ${bal > 0 ? 'text-green-300' : bal < 0 ? 'text-red-300' : 'text-gray-300'}`}>
                    {bal > 0 ? '+' : ''}{bal < 0 ? '−' : ''}${Math.abs(bal)}
                  </p>
                </div>
              )
            })}
          </div>

          {htLiveCarry > 0 && (
            <div className="bg-orange-900 rounded-xl px-4 py-3 text-center">
              <p className="text-orange-300 font-bold text-sm">🔥 Carrying over — next decided hole is worth ${stakes * (htLiveCarry + 1)}/player</p>
            </div>
          )}

          {/* Hole-by-hole: flip entry + result */}
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            <div className="grid grid-cols-[2.2rem_1fr] gap-2 px-3 py-2 text-xs text-gray-500 uppercase border-b border-gray-800">
              <span>H</span><span>Tap each player to set Heads / Tails</span>
            </div>
            {Array.from({ length: 18 }, (_, i) => i + 1).map(hole => {
              const row = htRows[hole - 1]
              const par = holePars[hole - 1] ?? 4
              return (
                <div key={hole} className={`px-3 py-2 border-b border-gray-800 last:border-0 ${row?.status === 'done' ? 'bg-gray-950' : row?.status === 'tied' ? 'bg-orange-950' : row?.status === 'reflip' ? 'bg-purple-950' : ''}`}>
                  <div className="flex items-center gap-2">
                    <span className="text-gray-400 text-sm font-bold w-7">
                      {hole}<span className="block text-[10px] text-gray-600 font-normal">p{par}</span>
                      {row && row.doubles > 0 && <span className="block text-[10px] text-purple-400 font-bold">×{Math.pow(2, row.doubles)}</span>}
                    </span>
                    <div className="grid grid-cols-4 gap-1.5 flex-1">
                      {players.map(p => {
                        const key = `${hole}-${p.id}`
                        const side = coinFlips[key]
                        const net = p.scores[hole] !== undefined ? (p.scores[hole] as number) - (strokesPerHole(p.handicap_index, holeHandicaps)[hole] ?? 0) : null
                        return (
                          <button
                            key={p.id}
                            onClick={() => cycleCoinFlip(hole, p.id)}
                            onDoubleClick={() => clearCoinFlip(hole, p.id)}
                            disabled={savingFlip === key}
                            className={`rounded-lg py-1.5 text-center transition ${
                              side === 'H' ? 'bg-blue-700 text-white' : side === 'T' ? 'bg-amber-700 text-white' : 'bg-gray-800 text-gray-500'
                            }`}
                          >
                            <span className="block text-[10px] truncate px-0.5">{p.name.split(' ')[0]}</span>
                            <span className="block text-sm font-bold">{side ?? '·'}{net !== null ? <span className="text-[10px] font-normal opacity-80"> {net}</span> : ''}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  {row && row.status === 'reflip' && (
                    <div className="flex items-center justify-between gap-2 mt-2 pl-9">
                      <p className="text-xs text-purple-300 font-semibold">{row.summary}</p>
                      <div className="flex items-center gap-2">
                        {row.doubles > 0 && (
                          <button onClick={() => resetDoubles(hole)} className="text-xs text-gray-500 underline">reset</button>
                        )}
                        <button
                          onClick={() => doubleAndReflip(hole, players.map(p => p.id))}
                          className="bg-purple-700 text-white text-xs font-bold rounded-lg px-3 py-1.5"
                        >Double &amp; re-flip</button>
                      </div>
                    </div>
                  )}
                  {row && (row.status === 'done' || row.status === 'tied') && (
                    <p className={`text-xs mt-1.5 pl-9 ${row.status === 'tied' ? 'text-orange-400' : 'text-gray-400'}`}>
                      <span className="text-gray-600">{row.format} · ${row.holeStake}/pt{row.doubles > 0 ? ` (×${Math.pow(2, row.doubles)})` : ''} — </span>{row.summary}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
          <p className="text-xs text-gray-600 text-center">Tap a tile to flip H ↔ T · double-tap to clear · net score shows after it&apos;s entered</p>
        </div>
      )}

      {/* Stroke summary + adjustment — Vegas only */}
      {gameType === 'vegas' && useHandicaps && players.length > 0 && (
        <div className="bg-gray-900 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm">Vegas Strokes</h3>
            <p className="text-xs text-gray-500">Tap +/− to adjust</p>
          </div>
          {(() => {
            const allP = [...team1, ...team2]
            const minHcp = allP.length > 0 ? Math.min(...allP.map(p => p.handicap_index)) : 0
            return allP.map(p => {
              const calculated = Math.max(0, Math.round(p.handicap_index - minHcp))
              const current = strokeOverrides[p.id] ?? (p.manual_strokes != null ? p.manual_strokes : calculated)
              return (
                <div key={p.id} className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-semibold">{p.name}</p>
                    <p className="text-xs text-gray-500">Hcp {p.handicap_index} · calculated {calculated}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={async () => {
                        const next = Math.max(0, current - 1)
                        setStrokeOverrides(prev => ({ ...prev, [p.id]: next }))
                        await supabase.from('players').update({ manual_strokes: next }).eq('id', p.id)
                        setPlayers(prev => prev.map(x => x.id === p.id ? { ...x, manual_strokes: next } : x))
                      }}
                      className="w-8 h-8 rounded-lg bg-gray-700 font-bold text-lg flex items-center justify-center"
                    >−</button>
                    <span className="w-6 text-center font-bold text-lg">{current}</span>
                    <button
                      onClick={async () => {
                        const next = current + 1
                        setStrokeOverrides(prev => ({ ...prev, [p.id]: next }))
                        await supabase.from('players').update({ manual_strokes: next }).eq('id', p.id)
                        setPlayers(prev => prev.map(x => x.id === p.id ? { ...x, manual_strokes: next } : x))
                      }}
                      className="w-8 h-8 rounded-lg bg-gray-700 font-bold text-lg flex items-center justify-center"
                    >+</button>
                    {(strokeOverrides[p.id] != null || p.manual_strokes != null) && current !== calculated && (
                      <button
                        onClick={async () => {
                          setStrokeOverrides(prev => { const n = { ...prev }; delete n[p.id]; return n })
                          await supabase.from('players').update({ manual_strokes: null }).eq('id', p.id)
                          setPlayers(prev => prev.map(x => x.id === p.id ? { ...x, manual_strokes: null } : x))
                        }}
                        className="text-xs text-gray-500 underline"
                      >reset</button>
                    )}
                  </div>
                </div>
              )
            })
          })()}
        </div>
      )}

      {/* Vegas scoreboard */}
      {gameType === 'vegas' && (
        <div>
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-bold text-lg">Vegas (${stakes}/pt)</h3>
            <div className="text-sm">
              {vegasWinner > 0
                ? <span className="text-green-400 font-bold">Team {vegasWinner} +${Math.abs(t1VegasMoney - t2VegasMoney).toFixed(2)}</span>
                : <span className="text-gray-400">All Square</span>
              }
            </div>
          </div>

          <div className="bg-gray-900 rounded-xl overflow-hidden">
            <div className="grid grid-cols-[2.5rem_1fr_1fr_3rem] gap-2 px-4 py-2 text-xs text-gray-500 uppercase border-b border-gray-800">
              <span>Hole</span><span className="text-center">T1</span><span className="text-center">T2</span><span className="text-right">Pts</span>
            </div>
            {vegasRows.map((vh: any) => (
              <div key={vh.hole}>
                <button
                  onClick={() => setExpandedHole(expandedHole === vh.hole ? null : vh.hole)}
                  className={`w-full grid grid-cols-[2.5rem_1fr_1fr_3rem] gap-2 px-4 py-2 border-b border-gray-800 text-sm text-left transition ${vh.winner === 1 ? 'bg-blue-950' : vh.winner === 2 ? 'bg-red-950' : ''}`}
                >
                  <span className="text-gray-500 self-center">
                    {vh.hole}
                    {vh.events?.length > 0 && <span className="ml-1 text-yellow-400 text-xs">●</span>}
                  </span>
                  <span className={`text-center font-mono font-bold self-center ${vh.winner === 1 ? 'text-blue-300' : 'text-gray-400'}`}>{vh.t1Number}</span>
                  <span className={`text-center font-mono font-bold self-center ${vh.winner === 2 ? 'text-red-300' : 'text-gray-400'}`}>{vh.t2Number}</span>
                  <span className="text-right text-gray-300 self-center">{vh.points > 0 ? vh.points : '–'}</span>
                </button>
                {expandedHole === vh.hole && vh.events?.length > 0 && (
                  <div className="px-4 py-3 bg-gray-800 border-b border-gray-700 space-y-1">
                    {vh.events.map((e: string, i: number) => (
                      <p key={i} className="text-xs text-yellow-300">{e}</p>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {vegasRows.length === 0 && (
              <p className="text-center text-gray-500 py-6 text-sm">Vegas starts once both teams have scores</p>
            )}
          </div>
          {vegasRows.length > 0 && (
            <p className="text-xs text-gray-600 text-center mt-1">Tap a hole with ● to see what happened</p>
          )}
        </div>
      )}

      {/* Closest to the Pin — team-based, not shown for individual skins */}
      {par3Holes.length > 0 && !isIndividual && (
        <div>
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-bold text-lg">Closest to the Pin</h3>
            <span className="text-sm text-gray-400">${ctpStakes}/hole</span>
          </div>
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            <div className="grid grid-cols-[3rem_1fr_1fr] gap-2 px-4 py-2 text-xs text-gray-500 uppercase border-b border-gray-800">
              <span>Hole</span><span className="text-center">Team 1</span><span className="text-center">Team 2</span>
            </div>
            {par3Holes.map(hole => {
              const winner = ctpResults[hole]
              return (
                <div key={hole} className="grid grid-cols-[3rem_1fr_1fr] gap-2 px-4 py-3 border-b border-gray-800 last:border-0 items-center">
                  <span className="text-gray-400 text-sm font-bold">#{hole}</span>
                  <button
                    onClick={() => saveCtp(hole, 1)}
                    disabled={savingCtp === hole}
                    className={`mx-1 py-2 rounded-xl text-sm font-bold transition ${
                      winner === 1 ? 'bg-green-700 text-white' : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                    }`}
                  >
                    {winner === 1 ? '✓ T1 Wins' : 'T1'}
                  </button>
                  <button
                    onClick={() => saveCtp(hole, 2)}
                    disabled={savingCtp === hole}
                    className={`mx-1 py-2 rounded-xl text-sm font-bold transition ${
                      winner === 2 ? 'bg-green-700 text-white' : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                    }`}
                  >
                    {winner === 2 ? '✓ T2 Wins' : 'T2'}
                  </button>
                </div>
              )
            })}
          </div>
          <div className="grid grid-cols-2 gap-3 mt-3">
            {[{ wins: t1CtpWins, money: t1CtpMoney, n: 1 }, { wins: t2CtpWins, money: t2CtpMoney, n: 2 }].map(({ wins, money, n }) => (
              <div key={n} className="bg-gray-800 rounded-xl p-3 text-center">
                <p className="text-xs text-gray-400">Team {n} CTP</p>
                <p className="text-xl font-bold">{wins} holes</p>
                <p className="text-green-400 text-sm font-semibold">${money.toFixed(2)}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Payout Summary */}
      {isHeadsTails ? (
        <div>
          <h3 className="font-bold text-lg mb-3">Payout Summary</h3>
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            {[...players].sort((a, b) => (htTotals[b.id] ?? 0) - (htTotals[a.id] ?? 0)).map(p => {
              const bal = htTotals[p.id] ?? 0
              return (
                <div key={p.id} className="grid grid-cols-[1fr_5rem] px-4 py-3 border-b border-gray-800 last:border-0 text-sm">
                  <span className="font-semibold">{p.name}</span>
                  <span className={`text-right font-bold ${bal > 0 ? 'text-green-400' : bal < 0 ? 'text-red-400' : 'text-gray-500'}`}>
                    {bal > 0 ? '+' : bal < 0 ? '−' : ''}${Math.abs(bal)}
                  </span>
                </div>
              )
            })}
          </div>
          {htLiveCarry > 0 && (
            <p className="text-xs text-orange-400 text-center mt-2">Carrying over — next decided hole worth ${stakes * (htLiveCarry + 1)}/player</p>
          )}
          <p className="text-xs text-gray-600 text-center mt-1">Balances always sum to $0 — it&apos;s zero-sum every hole</p>
        </div>
      ) : isSkins ? (
        <div>
          <h3 className="font-bold text-lg mb-3">Payout Summary</h3>
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            {players.map((p, i) => {
              const skins = skinsCounts[p.id] ?? 0
              const money = skins * stakes
              const maxSkins = Math.max(...players.map(x => skinsCounts[x.id] ?? 0))
              return (
                <div key={p.id} className={`grid grid-cols-[1fr_4rem_4rem] px-4 py-3 border-b border-gray-800 last:border-0 text-sm ${skins === maxSkins && skins > 0 ? 'bg-yellow-950' : ''}`}>
                  <span className="font-semibold">{p.name}</span>
                  <span className="text-center text-gray-400">{skins} skin{skins !== 1 ? 's' : ''}</span>
                  <span className={`text-right font-bold ${money > 0 ? 'text-green-400' : 'text-gray-500'}`}>${money.toFixed(0)}</span>
                </div>
              )
            })}
          </div>
          {remainingCarryover > 0 && (
            <p className="text-xs text-orange-400 text-center mt-2">${remainingCarryover * stakes} unclaimed — carried over to next hole</p>
          )}
        </div>
      ) : (
        <div>
          <h3 className="font-bold text-lg mb-3">Payout Summary</h3>
          <div className="bg-gray-900 rounded-xl overflow-hidden">
            <div className="grid grid-cols-3 px-4 py-2 text-xs text-gray-500 uppercase border-b border-gray-800">
              <span></span><span className="text-center">Team 1</span><span className="text-center">Team 2</span>
            </div>
            {gameType === 'vegas' && (
              <div className="grid grid-cols-3 px-4 py-3 border-b border-gray-800 text-sm">
                <span className="text-gray-400">Vegas</span>
                <span className={`text-center font-semibold ${vegasWinner === 1 ? 'text-green-400' : 'text-gray-300'}`}>${t1VegasMoney.toFixed(2)}</span>
                <span className={`text-center font-semibold ${vegasWinner === 2 ? 'text-green-400' : 'text-gray-300'}`}>${t2VegasMoney.toFixed(2)}</span>
              </div>
            )}
            {par3Holes.length > 0 && (
              <div className="grid grid-cols-3 px-4 py-3 border-b border-gray-800 text-sm">
                <span className="text-gray-400">CTP</span>
                <span className={`text-center font-semibold ${t1CtpMoney > t2CtpMoney ? 'text-green-400' : 'text-gray-300'}`}>${t1CtpMoney.toFixed(2)}</span>
                <span className={`text-center font-semibold ${t2CtpMoney > t1CtpMoney ? 'text-green-400' : 'text-gray-300'}`}>${t2CtpMoney.toFixed(2)}</span>
              </div>
            )}
            <div className="grid grid-cols-3 px-4 py-4 text-base font-bold">
              <span>Total</span>
              <span className={`text-center ${overallWinner === 1 ? 'text-green-400' : 'text-gray-200'}`}>${t1Total.toFixed(2)}</span>
              <span className={`text-center ${overallWinner === 2 ? 'text-green-400' : 'text-gray-200'}`}>${t2Total.toFixed(2)}</span>
            </div>
          </div>
          {overallWinner > 0 && (
            <div className="mt-3 bg-green-900 rounded-xl px-4 py-3 text-center">
              <p className="text-green-300 font-bold">Team {overallWinner} wins ${Math.abs(t1Total - t2Total).toFixed(2)} 💰</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
