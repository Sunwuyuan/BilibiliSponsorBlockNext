package cid

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"strings"
	"time"
)

type previewLayout struct {
	Cols   int             `json:"img_x_len"`
	Rows   int             `json:"img_y_len"`
	Width  int             `json:"img_x_size"`
	Height int             `json:"img_y_size"`
	Images []string        `json:"image"`
	Index  json.RawMessage `json:"index"`
	PVData string          `json:"pvdata"`
}

func previewURL(raw string) (string, error) {
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || !strings.HasSuffix(strings.ToLower(u.Hostname()), ".hdslb.com") {
		return "", errors.New("invalid_preview_host")
	}
	if port := u.Port(); port != "" && !(u.Scheme == "http" && port == "80" || u.Scheme == "https" && port == "443") {
		return "", errors.New("invalid_preview_host")
	}
	u.Scheme = "https"
	u.Host = strings.ToLower(u.Hostname())
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String(), nil
}

// FetchFingerprint shares the report's deadline, Redis rate limiter and download budget
// with metadata and the other fingerprints used to verify a replacement.
func FetchFingerprint(ctx context.Context, config map[string]any, video, cid string, duration float64) (Fingerprint, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	if !bvid.MatchString(video) || !validCID(cid) || !(duration > 0) || math.IsInf(duration, 0) {
		return Fingerprint{}, errors.New("invalid_video_metadata")
	}
	if b, _ := ctx.Value(budgetKey{}).(*reportBudget); b == nil {
		client, err := reportRedis(config)
		if err != nil {
			return Fingerprint{}, errors.New("bilibili_rate_limit_unavailable")
		}
		defer client.Close()
		ctx = context.WithValue(ctx, budgetKey{}, &reportBudget{db: client})
	}
	manifest, err := fetchBilibiliAPI(ctx, config, "/x/player/videoshot", url.Values{"bvid": {video}, "cid": {cid}, "index": {"1"}})
	if err != nil {
		return Fingerprint{}, err
	}
	return fingerprintFromManifest(ctx, manifest, duration, func(raw string, limit int) ([]byte, error) { return fetchBilibili(ctx, config, raw, "cdn", limit) })
}

func fingerprintFromManifest(ctx context.Context, manifest []byte, duration float64, fetch func(string, int) ([]byte, error)) (Fingerprint, error) {
	var layout previewLayout
	if json.Unmarshal(manifest, &layout) != nil || layout.Cols <= 0 || layout.Cols > 20 || layout.Rows <= 0 || layout.Rows > 20 || layout.Width <= 0 || layout.Height <= 0 || layout.Width > 20000000/layout.Cols/layout.Rows/layout.Height || len(layout.Images) == 0 || len(layout.Images) > 12 {
		return Fingerprint{}, errors.New("invalid_preview_layout")
	}
	var index []float64
	if len(layout.Index) > 0 && layout.Index[0] == '[' {
		var entries []any
		if json.Unmarshal(layout.Index, &entries) != nil {
			return Fingerprint{}, errors.New("invalid_preview_index")
		}
		for _, v := range entries {
			n, ok := v.(float64)
			if !ok {
				return Fingerprint{}, errors.New("invalid_preview_index")
			}
			index = append(index, n)
		}
	}
	if len(index) == 0 {
		if duration >= 65535 || layout.PVData == "" {
			return Fingerprint{}, errors.New("missing_preview_index")
		}
		raw, err := previewURL(layout.PVData)
		if err != nil {
			return Fingerprint{}, err
		}
		data, err := fetch(raw, 8192)
		if err != nil {
			return Fingerprint{}, err
		}
		if len(data)%2 != 0 {
			return Fingerprint{}, errors.New("invalid_preview_index")
		}
		for i := 0; i < len(data); i += 2 {
			index = append(index, float64(binary.BigEndian.Uint16(data[i:])))
		}
	}
	cells := layout.Cols * layout.Rows
	count := len(index) - 1
	if count < 24 || count > 1200 || index[0] != 0 || index[1] != 0 || count > cells*len(layout.Images) || count <= cells*(len(layout.Images)-1) {
		return Fingerprint{}, errors.New("invalid_preview_index")
	}
	for i, t := range index[1:] {
		if math.Trunc(t) != t || t < 0 || t >= duration || (i > 0 && t <= index[i]) {
			return Fingerprint{}, errors.New("invalid_preview_index")
		}
	}
	p := Fingerprint{Duration: duration, Frames: make([]PreviewFrame, 0, count)}
	seen := map[string]bool{}
	for _, s := range layout.Images {
		raw, err := previewURL(s)
		if err != nil {
			return Fingerprint{}, err
		}
		if seen[raw] {
			return Fingerprint{}, errors.New("duplicate_preview_sheets")
		}
		seen[raw] = true
		p.ImageURLs = append(p.ImageURLs, raw)
	}
	for _, s := range p.ImageURLs {
		if err := ctx.Err(); err != nil {
			return Fingerprint{}, err
		}
		body, err := fetch(s, 4<<20)
		if err != nil {
			return Fingerprint{}, err
		}
		rgb, err := decodePreviewSheet(ctx, body, layout)
		if err != nil {
			return Fingerprint{}, err
		}
		for cell := 0; cell < cells && len(p.Frames) < count; cell++ {
			pixels := make([]byte, 432)
			for y := 0; y < 9; y++ {
				offset := ((cell/layout.Cols*9+y)*layout.Cols + cell%layout.Cols) * 48
				copy(pixels[y*48:(y+1)*48], rgb[offset:offset+48])
			}
			p.Frames = append(p.Frames, PreviewFrame{Time: index[len(p.Frames)+1], Pixels: pixels})
		}
	}
	return p, nil
}
