package cid

import "math"

type timeline struct {
	support, structural, longestDifference, longestGap float64
	informative, distinct                              int
}

func measureTimeline(pairs []pair, frames []frameFeature, start, end float64) timeline {
	stats := timeline{support: 1, structural: 1, distinct: distinctCount(frames, pairs, 3)}
	for _, p := range pairs {
		if p.informative && p.structural() {
			stats.informative++
		}
	}
	for side := 0; side < 2; side++ {
		prev := start
		var total, supported, structured, run float64
		for i, p := range pairs {
			t := math.Max(start, math.Min(end, p.time(side)))
			left, right := start, end
			if i > 0 {
				left = math.Max(start, (pairs[i-1].time(side)+t)/2)
			}
			if i+1 < len(pairs) {
				right = math.Min(end, (t+pairs[i+1].time(side))/2)
			}
			weight := math.Max(0, math.Min(10, right-left))
			total += weight
			if p.kind != "different" {
				supported += weight
				run = 0
			} else {
				run += weight
				stats.longestDifference = math.Max(stats.longestDifference, run)
			}
			if p.informative && p.structural() {
				structured += weight
			}
			stats.longestGap = math.Max(stats.longestGap, t-prev)
			prev = t
		}
		stats.longestGap = math.Max(stats.longestGap, end-prev)
		if total > 0 {
			supported /= total
			structured /= total
		}
		stats.support = math.Min(stats.support, supported)
		stats.structural = math.Min(stats.structural, structured)
	}
	return stats
}
func eligibleSemantic(s Segment) bool {
	return s.ActionType == "skip" && (s.Category == "sponsor" || s.Category == "selfpromo" || s.Category == "intro" || s.Category == "outro")
}
func boundaryCrossings(frames [2][]frameFeature, pairs []pair, edge float64) []map[string]float64 {
	crossings := []map[string]float64{}
	for _, p := range pairs {
		if anchor(p) || math.Abs(p.old-edge) > 8 || math.Abs(p.next-edge) > 8 {
			continue
		}
		for side := 0; side < 2; side++ {
			t := p.time(1 - side)
			target := frameAt(frames[1-side], t)
			near := frameRange(frames[side], t-10, t+10)
			for i := range near {
				f := &near[i]
				if !((f.time < edge-1 && t >= edge) || (f.time > edge+1 && t < edge)) {
					continue
				}
				a, b := f, target
				if side == 1 {
					a, b = b, a
				}
				if compareFrame(a, b).kind == "strong" {
					crossings = append(crossings, map[string]float64{"oldTime": a.time, "newTime": b.time})
				}
			}
		}
	}
	return crossings
}
func semanticMatch(frames [2][]frameFeature, pairs []pair, duration float64, s Segment, proof map[string]any) bool {
	start, end := s.StartTime, s.EndTime
	reasons := []string{}
	if proof != nil {
		proof["category"] = s.Category
		defer func() { proof["reasons"] = reasons }()
	}
	if !eligibleSemantic(s) || !(start >= 0 && end <= duration && end-start >= 20 && end-start <= 300) {
		reasons = append(reasons, "semantic_ineligible_interval")
	}
	from, to := math.Max(0, start-30), math.Min(duration, end+30)
	corePairs, windowPairs := within(pairs, start, end, 1), within(pairs, from, to, 1)
	core := measureTimeline(corePairs, frames[0], start, end)
	var thirds [3]int
	for third := 0; third < 3; third++ {
		lo, hi := start+(end-start)*float64(third)/3, start+(end-start)*float64(third+1)/3
		for _, p := range corePairs {
			if p.informative && p.structural() && p.old >= lo && p.old <= hi {
				thirds[third]++
			}
		}
	}
	if len(corePairs) < 6 || core.informative < 4 || core.distinct < 3 || thirds[0] == 0 || thirds[1] == 0 || thirds[2] == 0 {
		reasons = append(reasons, "semantic_insufficient_distributed_anchors")
	}
	if core.support < 0.7 || core.structural < 0.5 {
		reasons = append(reasons, "semantic_core_mismatch")
	}
	if core.longestDifference > 12 {
		reasons = append(reasons, "semantic_sustained_difference")
	}
	window := measureTimeline(windowPairs, frames[0], from, to)
	var anchors []pair
	for _, p := range windowPairs {
		if anchor(p) {
			anchors = append(anchors, p)
		}
	}
	if window.longestGap > 15 || core.longestGap > 12 {
		reasons = append(reasons, "semantic_insufficient_coverage")
	}
	if window.support < 0.7 || window.structural < 0.6 || len(anchors) < 6 {
		reasons = append(reasons, "semantic_context_mismatch")
	}
	offset := math.Max(math.Abs(medianOffset(anchors)), maximumChunkOffset(anchors, from, to, 3))
	boundaries := []map[string]any{}
	badBoundary := false
	for side, t := range []float64{start, end} {
		var before, after *pair
		var exterior []pair
		for i := range anchors {
			p := &anchors[i]
			if p.old <= t && p.next <= t+1 && t-p.old <= 15 && t-p.next <= 16 {
				before = p
			}
			if after == nil && p.old >= t && p.next >= t-1 && p.old-t <= 15 && p.next-t <= 16 {
				after = p
			}
			if (side == 0 && p.old <= t && p.next <= t+1) || (side == 1 && p.old >= t && p.next >= t-1) {
				exterior = append(exterior, *p)
			}
		}
		edge := side == 0 && start == 0 || side == 1 && end == duration
		bracketed := (before != nil || t == 0) && (after != nil || t == duration) && (edge || len(exterior) >= 2)
		var gap float64
		if before != nil && after != nil {
			gap = math.Max(after.old-before.old, after.next-before.next)
		}
		if len(exterior) >= 2 {
			offset = math.Max(offset, math.Abs(medianOffset(exterior)))
		}
		crossings := boundaryCrossings(frames, windowPairs, t)
		badBoundary = badBoundary || !bracketed || gap > 20 || len(crossings) > 0
		if proof != nil {
			point := func(p *pair) any {
				if p == nil {
					return nil
				}
				return map[string]float64{"oldTime": p.old, "newTime": p.next}
			}
			boundaries = append(boundaries, map[string]any{"time": t, "bracketed": bracketed, "gap": gap, "exteriorAnchors": len(exterior), "before": point(before), "after": point(after), "crossings": crossings})
		}
	}
	if offset > 1.5 {
		reasons = append(reasons, "semantic_timeline_offset")
	}
	if badBoundary {
		reasons = append(reasons, "semantic_boundary_unverified")
	}
	if proof != nil {
		stats := func(t timeline, n int) map[string]any {
			return map[string]any{"comparedFrames": n, "support": t.support, "structural": t.structural, "informative": t.informative, "distinct": t.distinct, "longestDifference": t.longestDifference, "longestUncompared": t.longestGap}
		}
		proof["thirds"], proof["strictAnchors"], proof["maximumOffset"], proof["boundaries"], proof["core"], proof["window"] = thirds, len(anchors), offset, boundaries, stats(core, len(corePairs)), stats(window, len(windowPairs))
	}
	return len(reasons) == 0
}
