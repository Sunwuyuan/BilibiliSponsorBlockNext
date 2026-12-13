package cid

import (
	"encoding/json"
	"math"
	"sort"
)

// Pixels contains the decoded 16 by 9 sRGB thumbnail. encoding/json decodes
// the base64 field in existing preview cache entries directly into this slice.
type PreviewFrame struct {
	Time   float64 `json:"time"`
	Pixels []byte  `json:"pixels"`
}
type Fingerprint struct {
	Duration  float64        `json:"duration"`
	Frames    []PreviewFrame `json:"frames"`
	ImageURLs []string       `json:"imageUrls"`
}

// CachedFingerprint loads a v2 Lanczos preview created by the existing API.
// The caller supplies the duration from current video metadata.
func CachedFingerprint(directory, video, id string, duration float64) (Fingerprint, bool) {
	if !bvid.MatchString(video) || !validCID(id) {
		return Fingerprint{}, false
	}
	raw := cachedValue(directory, "cidMigration.preview.bili-preview-v2-lanczos."+video+"."+id)
	var p Fingerprint
	if json.Unmarshal(raw, &p) != nil || !validPreview(p) || !(math.Abs(duration-p.Duration) < 1) {
		return Fingerprint{}, false
	}
	return p, true
}

type imageFeature struct {
	pixels   [432]float64
	centered [144]float64
	variance float64
}
type frameFeature struct {
	time      float64
	variants  [3]imageFeature
	histogram [24]float64
}
type pair struct {
	old, next               float64
	kind                    string
	informative             bool
	correlation, difference float64
	color                   float64
}

func (p pair) structural() bool { return p.kind == "strong" || p.kind == "similar" }

func validPreview(p Fingerprint) bool {
	if !(p.Duration >= 60 && p.Duration <= 7200) || len(p.Frames) < 24 || len(p.Frames) > 1200 || len(p.ImageURLs) == 0 || len(p.ImageURLs) > 12 {
		return false
	}
	seen := make(map[string]bool, len(p.ImageURLs))
	for _, u := range p.ImageURLs {
		if u == "" || seen[u] {
			return false
		}
		seen[u] = true
	}
	previous := -1.0
	for _, f := range p.Frames {
		if !(f.Time >= 0 && f.Time < p.Duration && f.Time > previous) || len(f.Pixels) != 432 {
			return false
		}
		previous = f.Time
	}
	return true
}

func features(frame PreviewFrame) frameFeature {
	f := frameFeature{time: frame.Time}
	for i, b := range frame.Pixels {
		p := float64(b) * 7 / 255
		low := int(p)
		frac := p - float64(low)
		offset := (i%3)*8 + low
		f.histogram[offset] += (1 - frac) / 144
		if low < 7 {
			f.histogram[offset+1] += frac / 144
		}
	}
	for k, inset := range []float64{0, 0.6, 1.2} {
		v := &f.variants[k]
		var mean float64
		for y := 0; y < 9; y++ {
			for x := 0; x < 16; x++ {
				sx := inset + (float64(x)+0.5)*(16-2*inset)/16 - 0.5
				sy := inset*9/16 + (float64(y)+0.5)*(9-18*inset/16)/9 - 0.5
				x0, y0 := int(sx), int(sy)
				dx, dy := sx-float64(x0), sy-float64(y0)
				i := 16*y + x
				for c := 0; c < 3; c++ {
					at := func(x, y int) float64 { return float64(frame.Pixels[(min(y, 8)*16+min(x, 15))*3+c]) }
					v.pixels[i*3+c] = at(x0, y0)*(1-dx)*(1-dy) + at(x0+1, y0)*dx*(1-dy) + at(x0, y0+1)*(1-dx)*dy + at(x0+1, y0+1)*dx*dy
				}
				v.centered[i] = v.pixels[3*i]*0.299 + v.pixels[3*i+1]*0.587 + v.pixels[3*i+2]*0.114
				mean += v.centered[i]
			}
		}
		mean /= 144
		for i := range v.centered {
			v.centered[i] -= mean
			v.variance += v.centered[i] * v.centered[i]
		}
	}
	return f
}

func pixelDistance(a, b *imageFeature) float64 {
	var d float64
	for i, x := range a.pixels {
		d += math.Abs(x - b.pixels[i])
	}
	return d / 432
}
func compareFrame(a, b *frameFeature) pair {
	var color float64
	for i, v := range a.histogram {
		color += math.Sqrt(v * b.histogram[i])
	}
	color /= 3
	bestScore := math.Inf(-1)
	var best pair
	for _, ab := range [][2]int{{0, 0}, {1, 0}, {2, 0}, {0, 1}, {0, 2}} {
		x, y := &a.variants[ab[0]], &b.variants[ab[1]]
		p := pair{old: a.time, next: b.time, kind: "different", informative: x.variance >= 64*144 && y.variance >= 64*144, difference: pixelDistance(x, y), color: color}
		rank := 0
		if p.informative {
			for i, v := range x.centered {
				p.correlation += v * y.centered[i]
			}
			p.correlation /= math.Sqrt(x.variance * y.variance)
			switch {
			case p.correlation >= 0.9 && p.difference <= 24:
				p.kind = "strong"
				rank = 3
			case p.correlation >= 0.75 && p.difference <= 28:
				p.kind = "similar"
				rank = 2
			case p.correlation >= 0.25 && p.difference <= 45 && color >= 0.95:
				p.kind = "appearance"
				rank = 1
			}
		} else if p.difference <= 3 {
			p.kind = "similar"
			rank = 2
		}
		score := float64(rank) + p.correlation*0.1 - p.difference/1000
		if score > bestScore {
			bestScore = score
			best = p
		}
	}
	return best
}

// Alignment scores depend only on timestamps. Computing visual features after
// tracing the winning path avoids matching a scene by visual similarity alone.
func align(a, b []frameFeature) []pair {
	width := len(b) + 1
	trace := make([]byte, (len(a)+1)*width)
	prev, cur := make([]float64, width), make([]float64, width)
	for i := 1; i <= len(a); i++ {
		for j := 1; j <= len(b); j++ {
			score := prev[j]
			direction := byte(1)
			if cur[j-1] > score {
				score = cur[j-1]
				direction = 2
			}
			d := math.Abs(a[i-1].time - b[j-1].time)
			if d <= 3 {
				weight := 1e4 - d
				if d == 0 {
					weight = 1e8
				}
				if diagonal := prev[j-1] + weight; diagonal >= score {
					score = diagonal
					direction = 3
				}
			}
			cur[j] = score
			trace[i*width+j] = direction
		}
		prev, cur = cur, prev
	}
	var pairs []pair
	for i, j := len(a), len(b); i > 0 && j > 0; {
		switch trace[i*width+j] {
		case 1:
			i--
		case 2:
			j--
		case 3:
			i--
			j--
			pairs = append(pairs, compareFrame(&a[i], &b[j]))
		}
	}
	for i, j := 0, len(pairs)-1; i < j; i, j = i+1, j-1 {
		pairs[i], pairs[j] = pairs[j], pairs[i]
	}
	return pairs
}

func median(values []float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sort.Float64s(values)
	m := len(values) / 2
	if len(values)%2 == 1 {
		return values[m]
	}
	return (values[m-1] + values[m]) / 2
}
