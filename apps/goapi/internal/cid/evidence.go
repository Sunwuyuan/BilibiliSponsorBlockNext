package cid

import (
	"math"
	"sort"
)

func ratio(count, total int) float64 {
	if total == 0 {
		return 0
	}
	return float64(count) / float64(total)
}

func describePair(p pair) map[string]any {
	return map[string]any{"oldTime": p.old, "newTime": p.next, "kind": p.kind, "informative": p.informative, "correlation": p.correlation, "difference": p.difference, "colorSimilarity": p.color}
}
func regionEvidence(s Segment, d Decision, times [2][]float64, pairs []pair) map[string]any {
	var reason any
	if d.Status != "accepted" {
		reason = d.Reason
	}
	var support, structural, informative int
	inside := within(pairs, s.StartTime, s.EndTime, 1)
	for _, p := range inside {
		if p.kind != "different" {
			support++
		}
		if p.structural() {
			structural++
			if p.informative {
				informative++
			}
		}
	}
	var unpaired [2]int
	for side, ts := range times {
		compared := map[float64]bool{}
		for _, p := range pairs {
			compared[p.time(side)] = true
		}
		for _, t := range ts {
			if t >= s.StartTime && t <= s.EndTime && !compared[t] {
				unpaired[side]++
			}
		}
	}
	if informative == 0 {
		support, structural = 0, 0
	}
	return map[string]any{"startTime": s.StartTime, "endTime": s.EndTime, "matchRatio": ratio(support, len(inside)), "structuralMatchRatio": ratio(structural, len(inside)), "boundaryMatched": reason == nil, "reason": reason, "comparedFrames": len(inside), "unpairedOldFrames": unpaired[0], "unpairedNewFrames": unpaired[1]}
}
func mergeRanges(ranges [][2]float64) [][2]float64 {
	sort.Slice(ranges, func(i, j int) bool { return ranges[i][0] < ranges[j][0] })
	out := [][2]float64{}
	for _, r := range ranges {
		if n := len(out); n > 0 && out[n-1][1] >= r[0] {
			out[n-1][1] = math.Max(out[n-1][1], r[1])
		} else {
			out = append(out, r)
		}
	}
	return out
}
func recordEvidence(out map[string]any, old, next Fingerprint, global Decision, frames [2][]frameFeature, times [2][]float64, pairs []pair, segments []Segment, checks []SegmentCheck) {
	out["globalStatus"], out["globalReason"], out["segmentChecks"] = global.Status, global.Reason, checks
	out["oldFrames"], out["newFrames"] = len(old.Frames), len(next.Frames)
	for side, key := range []string{"sampleTimes", "newSampleTimes"} {
		out[key] = append([]float64{}, times[side]...)
	}
	var supported, structured int
	anchors := []pair{}
	strict, mismatch, strictMismatch := []float64{}, []float64{}, []float64{}
	seen := map[float64]bool{}
	compared := [2]map[float64]bool{{}, {}}
	matched := [2]map[float64]bool{{}, {}}
	observations := make([]map[string]any, 0, len(pairs))
	for _, p := range pairs {
		observations = append(observations, describePair(p))
		compared[0][p.old], compared[1][p.next] = true, true
		if p.kind != "different" {
			supported++
			matched[0][p.old], matched[1][p.next] = true, true
		} else {
			for _, t := range []float64{p.old, p.next} {
				if !seen[t] {
					mismatch = append(mismatch, t)
					seen[t] = true
				}
			}
		}
		if p.structural() {
			structured++
			if p.informative {
				anchors = append(anchors, p)
			}
		}
		if anchor(p) {
			strict = append(strict, p.old)
		} else {
			strictMismatch = append(strictMismatch, p.old)
		}
	}
	sort.Float64s(mismatch)
	out["pairs"], out["mismatchTimes"], out["strictInformativeTimes"], out["strictMismatchTimes"] = observations, mismatch, strict, strictMismatch
	out["comparedFrames"], out["matchedFrames"], out["matchRatio"], out["structuralMatchRatio"] = len(pairs), supported, ratio(supported, len(pairs)), ratio(structured, len(pairs))
	out["informativeMatches"], out["distinctMatches"], out["medianOffset"], out["coverage"] = len(anchors), distinctCount(frames[0], anchors, 12), medianOffset(anchors), 0
	if len(anchors) > 1 {
		out["coverage"] = (anchors[len(anchors)-1].old - anchors[0].old) / old.Duration
	}
	var different, gaps [][2]float64
	for side, key := range []string{"unpairedOldTimes", "unpairedNewTimes"} {
		unpaired := []float64{}
		for i, t := range times[side] {
			if matched[side][t] {
				continue
			}
			l, r := 0.0, old.Duration
			if i > 0 {
				l = (times[side][i-1] + t) / 2
			}
			if i+1 < len(times[side]) {
				r = (times[side][i+1] + t) / 2
			}
			if !compared[side][t] {
				unpaired = append(unpaired, t)
				gaps = append(gaps, [2]float64{l, r})
			} else {
				different = append(different, [2]float64{l, r})
			}
		}
		out[key] = unpaired
	}
	out["excludedRanges"], out["uncomparedRanges"] = mergeRanges(different), mergeRanges(gaps)
	protectedTimes := map[float64]bool{}
	regions := []map[string]any{}
	protectedCount := 0
	for _, s := range segments {
		if s.ActionType == "full" {
			continue
		}
		protectedCount++
		for _, t := range times[0] {
			if t >= s.StartTime-10 && t <= s.EndTime+10 {
				protectedTimes[t] = true
			}
		}
		if global.Status == "accepted" {
			d := protected(s, old.Duration, times, pairs)
			regions = append(regions, regionEvidence(s, d, times, pairs))
		}
	}
	protectedMatched := 0
	for _, p := range pairs {
		if protectedTimes[p.old] && p.structural() {
			protectedMatched++
		}
	}
	out["regions"], out["protectedSegments"], out["protectedSamples"], out["protectedMatchedSamples"] = regions, protectedCount, len(protectedTimes), protectedMatched
}
