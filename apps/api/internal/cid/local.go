package cid

import (
	"math"
	"sort"
)

func (p pair) time(side int) float64 {
	if side == 0 {
		return p.old
	}
	return p.next
}
func within(pairs []pair, start, end, tolerance float64) []pair {
	var out []pair
	for _, p := range pairs {
		if p.old >= start && p.old <= end && p.next >= start-tolerance && p.next <= end+tolerance {
			out = append(out, p)
		}
	}
	return out
}
func frameAt(frames []frameFeature, t float64) *frameFeature {
	i := sort.Search(len(frames), func(i int) bool { return frames[i].time >= t })
	return &frames[i]
}
func frameRange(frames []frameFeature, start, end float64) []frameFeature {
	first := sort.Search(len(frames), func(i int) bool { return frames[i].time >= start })
	last := sort.Search(len(frames), func(i int) bool { return frames[i].time > end })
	return frames[first:last]
}
func distinctCount(frames []frameFeature, pairs []pair, limit int) int {
	var distinct []*imageFeature
	for _, p := range pairs {
		if !p.informative || !p.structural() {
			continue
		}
		v := &frameAt(frames, p.old).variants[0]
		unique := true
		for _, d := range distinct {
			if pixelDistance(v, d) < 12 {
				unique = false
				break
			}
		}
		if unique {
			distinct = append(distinct, v)
			if len(distinct) >= limit {
				break
			}
		}
	}
	return len(distinct)
}
func medianOffset(pairs []pair) float64 {
	v := make([]float64, len(pairs))
	for i, p := range pairs {
		v[i] = p.next - p.old
	}
	return median(v)
}
func maximumChunkOffset(anchors []pair, start, end float64, minimum int) float64 {
	var offset float64
	for t := start; t < end; t += 15 {
		l := sort.Search(len(anchors), func(i int) bool { return anchors[i].old >= t })
		r := sort.Search(len(anchors), func(i int) bool { return anchors[i].old >= t+30 })
		if r-l >= minimum {
			offset = math.Max(offset, math.Abs(medianOffset(anchors[l:r])))
		}
	}
	return offset
}

type windowStats struct {
	compared, informative, distinct                                   int
	support, structural, coverage, longestMissing, longestGap, offset float64
}

func measureWindow(frames []frameFeature, pairs []pair, start, end float64) windowStats {
	local := within(pairs, start, end, 0)
	w := windowStats{compared: len(local), distinct: distinctCount(frames, local, 12)}
	var anchors []pair
	for _, p := range local {
		if p.kind != "different" {
			w.support++
		}
		if p.structural() {
			w.structural++
			if p.informative {
				anchors = append(anchors, p)
			}
		}
	}
	if w.compared > 0 {
		w.support /= float64(w.compared)
		w.structural /= float64(w.compared)
	}
	w.informative = len(anchors)
	w.offset = medianOffset(anchors)
	if len(anchors) > 1 && end > start {
		w.coverage = (anchors[len(anchors)-1].old - anchors[0].old) / (end - start)
	}
	for side := 0; side < 2; side++ {
		prev := start
		runStart := -1.0
		for i, p := range local {
			t := p.time(side)
			w.longestGap = math.Max(w.longestGap, t-prev)
			if p.kind == "different" {
				if runStart < 0 {
					runStart = start
					if i > 0 {
						runStart = (prev + t) / 2
					}
				}
				right := end
				if i+1 < len(local) {
					right = (t + local[i+1].time(side)) / 2
				}
				w.longestMissing = math.Max(w.longestMissing, right-runStart)
			} else {
				runStart = -1
			}
			prev = t
		}
		w.longestGap = math.Max(w.longestGap, end-prev)
	}
	return w
}
func localDecision(frames [2][]frameFeature, duration float64, s Segment, padding float64, proof map[string]any) (decision Decision) {
	start, end := math.Max(0, s.StartTime-padding), math.Min(duration, s.EndTime+padding)
	var times [2][]float64
	for side := range frames {
		frames[side] = frameRange(frames[side], math.Max(0, start-10), end+10)
		for _, f := range frames[side] {
			times[side] = append(times[side], f.time)
		}
	}
	pairs := align(frames[0], frames[1])
	core := protected(s, duration, times, pairs)
	w := measureWindow(frames[0], pairs, start, end)
	before, after := measureWindow(frames[0], pairs, start, s.StartTime), measureWindow(frames[0], pairs, s.EndTime, end)
	if proof != nil {
		stats := func(v windowStats, start, end float64) map[string]any {
			var total, unpaired [2]int
			for side, ts := range times {
				paired := map[float64]bool{}
				for _, p := range pairs {
					paired[p.time(side)] = true
				}
				for _, t := range ts {
					if t >= start && t <= end {
						total[side]++
						if !paired[t] {
							unpaired[side]++
						}
					}
				}
			}
			return map[string]any{"start": start, "end": end, "oldFrames": total[0], "newFrames": total[1], "supported": int(math.Round(v.support * float64(v.compared))), "structural": int(math.Round(v.structural * float64(v.compared))), "comparedFrames": v.compared, "unpairedOldFrames": unpaired[0], "unpairedNewFrames": unpaired[1], "longestUncompared": v.longestGap, "matchRatio": v.support, "structuralMatchRatio": v.structural, "informative": v.informative, "distinct": v.distinct, "coverage": v.coverage, "medianOffset": v.offset, "longestMissing": v.longestMissing}
		}
		boundaries := []map[string]any{}
		for _, p := range pairs {
			if math.Abs(p.old-s.StartTime) <= 15 || math.Abs(p.old-s.EndTime) <= 15 {
				boundaries = append(boundaries, describePair(p))
			}
		}
		proof["core"], proof["boundaryPairs"], proof["window"], proof["padding"], proof["before"], proof["after"] = regionEvidence(s, core, times, pairs), boundaries, stats(w, start, end), padding, stats(before, start, s.StartTime), stats(after, s.EndTime, end)
		defer func() {
			if decision.Status == "accepted" {
				proof["reason"] = nil
			} else {
				proof["reason"] = decision.Reason
			}
		}()
	}
	if core.Status != "accepted" {
		return core
	}
	var anchors []pair
	for _, p := range pairs {
		if p.old >= start && p.old <= end && p.informative && p.structural() {
			anchors = append(anchors, p)
		}
	}
	if math.Abs(w.offset) > 1.5 || maximumChunkOffset(anchors, start, end, 4) > 1.5 {
		return Decision{"inconclusive", "local_timeline_offset"}
	}
	insufficient := Decision{"inconclusive", "insufficient_local_evidence"}
	if w.compared == 0 {
		return insufficient
	}
	if w.support < 0.85 || w.structural < 0.6 || w.longestMissing > 15 {
		return Decision{"rejected", "local_context_mismatch"}
	}
	weakSide := false
	for i, interval := range [][2]float64{{start, s.StartTime}, {s.EndTime, end}} {
		if interval[1]-interval[0] < 20 {
			continue
		}
		side := before
		if i == 1 {
			side = after
		}
		if side.compared > 0 && (side.support < 0.7 || side.structural < 0.5) {
			return Decision{"rejected", "one_side_context_mismatch"}
		}
		weakSide = weakSide || side.informative < 2
	}
	if weakSide || w.informative < 6 || w.distinct < 3 || w.coverage < 0.8 || w.longestGap > 15 {
		return insufficient
	}
	return Decision{"accepted", "matching_local_content_and_boundaries"}
}
