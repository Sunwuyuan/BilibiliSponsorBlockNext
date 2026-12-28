package cid

import (
	"math"
	"sort"
)

type Segment struct {
	UUID, ActionType, Category string
	StartTime, EndTime         float64
}
type Decision struct {
	Status string `json:"status"`
	Reason string `json:"reason"`
}
type SegmentCheck struct {
	UUID  string `json:"UUID"`
	Scope string `json:"scope"`
	Decision
	Start    float64          `json:"startTime"`
	End      float64          `json:"endTime"`
	Action   string           `json:"actionType"`
	Local    []map[string]any `json:"localAttempts,omitempty"`
	Semantic map[string]any   `json:"semantic,omitempty"`
}

func gapTooLarge(times []float64, limit float64) bool {
	for i := 1; i < len(times); i++ {
		if times[i]-times[i-1] > limit {
			return true
		}
	}
	return false
}
func bracketCoverage(times []float64, start, end float64) bool {
	first := sort.SearchFloat64s(times, start)
	last := sort.Search(len(times), func(i int) bool { return times[i] > end })
	return !gapTooLarge(times[max(0, first-1):min(len(times), last+1)], 10)
}
func anchor(p pair) bool { return p.structural() && p.informative && p.correlation >= 0.82 }
func anchoredBlank(p pair, pairs []pair) bool {
	if p.informative || !p.structural() || p.difference > 3 || math.Abs(p.old-p.next) > 1 {
		return false
	}
	var before, after bool
	for _, q := range pairs {
		if !anchor(q) {
			continue
		}
		a, b := q.old-p.old, q.next-p.next
		before = before || (a < 0 && a >= -15 && b < 0 && b >= -15)
		after = after || (a > 0 && a <= 15 && b > 0 && b <= 15)
	}
	return before && after
}
func protected(s Segment, duration float64, times [2][]float64, pairs []pair) Decision {
	insufficient := Decision{"inconclusive", "insufficient_segment_coverage"}
	changed := Decision{"rejected", "segment_region_changed"}
	start, end := s.StartTime, s.EndTime
	if !(start >= 0 && end >= start && end <= duration+1) {
		return insufficient
	}
	var count, supported, structural, informative, run int
	consecutive := false
	for _, p := range pairs {
		if p.old < start || p.old > end || p.next < start-1 || p.next > end+1 {
			continue
		}
		count++
		if p.kind != "different" {
			supported++
			run = 0
		} else {
			run++
			consecutive = consecutive || run > 1
		}
		if p.structural() {
			structural++
			if p.informative {
				informative++
			}
		}
	}
	if informative == 0 {
		return insufficient
	}
	if consecutive || float64(supported)/float64(count) < 0.85 || float64(structural)/float64(count) < 0.65 {
		return changed
	}
	for side, samples := range times {
		compared := make([]float64, len(pairs))
		for i, p := range pairs {
			compared[i] = p.old
			if side == 1 {
				compared[i] = p.next
			}
		}
		if !bracketCoverage(samples, start, end) || !bracketCoverage(compared, start, end) {
			return insufficient
		}
		for _, edge := range []float64{start, end} {
			i := sort.SearchFloat64s(samples, edge)
			if len(samples) == 0 || (i == 0 && edge > 10) || (i == len(samples) && duration-edge > 10) {
				return insufficient
			}
			for _, t := range samples[max(0, i-1):min(len(samples), i+1)] {
				if math.Abs(t-edge) > 10 {
					return insufficient
				}
				j := sort.SearchFloat64s(compared, t)
				if j == len(pairs) || compared[j] != t {
					return Decision{"inconclusive", "segment_boundary_unverified"}
				}
				p := pairs[j]
				other := p.next
				if side == 1 {
					other = p.old
				}
				sameSide := (t < edge && other <= edge+1) || (t >= edge && other >= edge-1)
				edgeBlank := (t == 0 || duration-t <= 5) && p.structural() && p.difference <= 3
				if !sameSide || !(anchor(p) || edgeBlank || anchoredBlank(p, pairs)) {
					return Decision{"inconclusive", "segment_boundary_unverified"}
				}
			}
			anchors := 0
			for j, t := range compared {
				if math.Abs(t-edge) <= 15 && anchor(pairs[j]) {
					anchors++
				}
			}
			if anchors < 2 {
				return insufficient
			}
		}
	}
	return Decision{"accepted", "matching_content_and_boundaries"}
}

func globalComparison(old, next Fingerprint, frames *[2][]frameFeature) (Decision, [2][]float64, []pair) {
	var times [2][]float64
	var pairs []pair
	result := func(status, reason string) (Decision, [2][]float64, []pair) {
		return Decision{status, reason}, times, pairs
	}
	if !validPreview(old) || !validPreview(next) {
		return result("inconclusive", "insufficient_previews")
	}
	if math.Abs(old.Duration-next.Duration) >= 1 {
		return result("rejected", "duration_mismatch")
	}
	for _, u := range old.ImageURLs {
		for _, v := range next.ImageURLs {
			if u == v {
				return result("inconclusive", "shared_preview_source")
			}
		}
	}
	for side, p := range []Fingerprint{old, next} {
		frames[side] = make([]frameFeature, len(p.Frames))
		for i, f := range p.Frames {
			frames[side][i] = features(f)
			times[side] = append(times[side], f.Time)
		}
	}
	pairs = align(frames[0], frames[1])
	var offsets, anchorTimes []float64
	var distinct []*imageFeature
	var supported, structured int
	var quarter [4][3]int
	var ranges [][2]float64
	var compared [2][]float64
	for _, p := range pairs {
		for side, t := range []float64{p.old, p.next} {
			compared[side] = append(compared[side], t)
			if p.kind != "different" {
				continue
			}
			samples := times[side]
			i := sort.SearchFloat64s(samples, t)
			left, right := 0.0, old.Duration
			if i > 0 {
				left = (samples[i-1] + t) / 2
			}
			if i+1 < len(samples) {
				right = (samples[i+1] + t) / 2
			}
			ranges = append(ranges, [2]float64{left, right})
		}
		q := min(3, int(p.old/old.Duration*4))
		sameQuarter := q == min(3, int(p.next/old.Duration*4))
		if sameQuarter {
			quarter[q][0]++
		}
		if p.kind != "different" {
			supported++
			if sameQuarter {
				quarter[q][1]++
			}
		}
		if p.structural() {
			structured++
			if sameQuarter {
				quarter[q][2]++
			}
			if p.informative {
				offsets = append(offsets, p.next-p.old)
				anchorTimes = append(anchorTimes, p.old)
				if len(distinct) < 12 {
					image := &frames[0][sort.SearchFloat64s(times[0], p.old)].variants[0]
					unique := true
					for _, d := range distinct {
						if pixelDistance(image, d) < 12 {
							unique = false
							break
						}
					}
					if unique {
						distinct = append(distinct, image)
					}
				}
			}
		}
	}
	for t := 0.0; t < old.Duration; t += 15 {
		l, r := sort.SearchFloat64s(anchorTimes, t), sort.SearchFloat64s(anchorTimes, t+30)
		if r-l >= 4 && math.Abs(median(append([]float64(nil), offsets[l:r]...))) > 1.5 {
			return result("inconclusive", "timeline_offset")
		}
	}
	if math.Abs(median(offsets)) > 1.5 {
		return result("inconclusive", "timeline_offset")
	}
	if len(pairs) == 0 {
		return result("inconclusive", "insufficient_aligned_evidence")
	}
	if float64(structured)/float64(len(pairs)) < 0.6 {
		return result("rejected", "visual_mismatch")
	}
	if float64(supported)/float64(len(pairs)) < 0.85 {
		return result("inconclusive", "insufficient_aligned_evidence")
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i][0] < ranges[j][0] })
	start, end := 0.0, 0.0
	for _, r := range ranges {
		if r[0] > end {
			start = r[0]
		}
		end = math.Max(end, r[1])
		if end-start > math.Min(30, old.Duration*0.05) {
			return result("rejected", "visual_mismatch")
		}
	}
	for _, q := range quarter {
		if q[0] == 0 {
			return result("inconclusive", "insufficient_visual_coverage")
		}
		if float64(q[1])/float64(q[0]) < 0.7 || float64(q[2])/float64(q[0]) < 0.4 {
			return result("rejected", "visual_mismatch")
		}
	}
	if len(anchorTimes) < 24 || len(distinct) < 8 || anchorTimes[0] > old.Duration*0.05 || anchorTimes[len(anchorTimes)-1] < old.Duration*0.95 || (anchorTimes[len(anchorTimes)-1]-anchorTimes[0])/old.Duration < 0.9 {
		return result("inconclusive", "insufficient_visual_coverage")
	}
	for side := range times {
		gap := math.Max(15, old.Duration*0.025)
		if gapTooLarge(times[side], gap) || gapTooLarge(compared[side], gap) {
			return result("inconclusive", "insufficient_visual_coverage")
		}
	}
	return result("accepted", "matching_content_and_boundaries")
}

// VerifySegments applies the preview checks to each UUID independently.
func VerifySegments(old, next Fingerprint, segments []Segment) []SegmentCheck {
	return verify(old, next, segments, nil)
}
func verify(old, next Fingerprint, segments []Segment, proof map[string]any) []SegmentCheck {
	var frames [2][]frameFeature
	global, times, pairs := globalComparison(old, next, &frames)
	canCheckLocal := global.Reason == "visual_mismatch" || global.Reason == "timeline_offset" || global.Reason == "insufficient_aligned_evidence" || global.Reason == "insufficient_visual_coverage"
	local := map[[3]float64]Decision{}
	localEvidence := map[[3]float64]map[string]any{}
	type semanticKey struct {
		category   string
		start, end float64
	}
	semantic := map[semanticKey]bool{}
	semanticEvidence := map[semanticKey]map[string]any{}
	checks := make([]SegmentCheck, len(segments))
	for i, s := range segments {
		d := global
		scope := "none"
		check := SegmentCheck{UUID: s.UUID, Start: s.StartTime, End: s.EndTime, Action: s.ActionType, Scope: scope}
		if !(s.StartTime >= 0 && s.EndTime >= s.StartTime && s.EndTime <= old.Duration+1) {
			check.Decision = Decision{"rejected", "segment_out_of_bounds"}
			checks[i] = check
			continue
		}
		if global.Status == "accepted" {
			scope = "global"
			if s.ActionType != "full" {
				d = protected(s, old.Duration, times, pairs)
			}
		} else if s.ActionType == "full" {
			d.Reason = "full_requires_global_check"
		} else if canCheckLocal {
			for _, padding := range []float64{30, 60} {
				key := [3]float64{s.StartTime, s.EndTime, padding}
				v, ok := local[key]
				if !ok {
					if len(local) >= 100 {
						d = Decision{"inconclusive", "too_many_local_regions"}
						break
					}
					if proof != nil {
						localEvidence[key] = map[string]any{}
					}
					v = localDecision(frames, old.Duration, s, padding, localEvidence[key])
					local[key] = v
				}
				d = v
				if proof != nil {
					check.Local = append(check.Local, localEvidence[key])
				}
				scope = "local30"
				if padding == 60 {
					scope = "local60"
				}
				if v.Reason != "insufficient_local_evidence" {
					break
				}
			}
		}
		if d.Status != "accepted" && d.Reason != "too_many_local_regions" && eligibleSemantic(s) && (global.Status == "accepted" || canCheckLocal) {
			key := semanticKey{s.Category, s.StartTime, s.EndTime}
			matched, ok := semantic[key]
			if !ok && len(semantic) < 100 {
				if proof != nil {
					semanticEvidence[key] = map[string]any{}
				}
				matched = semanticMatch(frames, pairs, old.Duration, s, semanticEvidence[key])
				semantic[key] = matched
			}
			check.Semantic = semanticEvidence[key]
			if matched {
				scope = "semantic"
				d = Decision{"accepted", "matching_semantic_skip_context"}
			}
		}
		check.Scope, check.Decision = scope, d
		checks[i] = check
	}
	if proof != nil {
		recordEvidence(proof, old, next, global, frames, times, pairs, segments, checks)
	}
	return checks
}
