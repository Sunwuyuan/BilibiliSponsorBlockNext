// Package browser defines the ordering and filtering of raw segment reports.
// The site and single-peer journal reports use the same rules before formatting.
package browser

import (
	"cmp"
	"fmt"
	"maps"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

type Row = map[string]any

const Size = 25

var Labels = map[string]string{
	"sponsor":          "赞助/恰饭",
	"selfpromo":        "无偿/自我推广",
	"exclusive_access": "独家访问/抢先体验",
	"interaction":      "三连/互动提醒",
	"poi_highlight":    "精彩时刻/重点",
	"intro":            "过场/开场动画",
	"outro":            "鸣谢/结束画面",
	"preview":          "回顾/概要",
	"padding":          "填充内容/前黑/后黑",
	"filler":           "离题闲聊/玩笑",
	"music_offtopic":   "音乐:非音乐部分",
	"jumpscare":        "惊吓片段",
	"aigc_voiceover":   "AI 配音",
	"aigc_script":      "AI 文案",
	"aigc_video":       "AI 视频",
	"aigc_overall":     "AI 生成",
}

// CompleteViews sums only deduplicated records. Callers keep a local-only
// total when any remote record is missing its measurement.
func CompleteViews(rows []Row) (float64, bool) {
	var sum float64
	for _, row := range rows {
		if row["views"] == nil {
			return 0, false
		}
		sum += numeric(row["views"])
	}
	return sum, true
}

func Format(raw Row) Row {
	r := maps.Clone(raw)
	for _, k := range []string{"votes", "views", "hidden", "shadowhidden", "locked"} {
		if r[k] != nil {
			r[k] = fmt.Sprint(r[k])
		}
	}
	for _, k := range []string{"duration", "starttime", "endtime", "length"} {
		if r[k] == nil {
			continue
		}
		n := numeric(r[k])
		ms := int64(math.Round(math.Abs(n) * 1000))
		sign := ""
		if n < 0 {
			sign = "-"
		}
		r[k] = fmt.Sprintf("%s%02d:%02d.%03d", sign, ms/60000, ms/1000%60, ms%1000)
	}
	if label := Labels[fmt.Sprint(r["category"])]; label != "" {
		r["category"] = label
	}
	r["timesubmitted"] = time.UnixMilli(int64(numeric(r["timesubmitted"]))).In(beijing).Format("2006-01-02 15:04:05")
	if _, ok := r["vip"].(bool); !ok {
		r["vip"] = numeric(r["vip"]) != 0
	}
	return r
}

var beijing = time.FixedZone("UTC+8", 8*3600)

func Bounds(raw string, total, size int) (number, pages, offset int) {
	pages = max(1, (total+size-1)/size)
	n, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	switch {
	case err != nil || math.IsInf(n, 0) || math.Trunc(n) != n:
		number = 1
	case n < 1 || n > float64(pages):
		number = pages
	default:
		number = int(n)
	}
	return number, pages, (number - 1) * size
}

func Columns(kind string) (columns, filters []string) {
	switch kind {
	case "index":
		return strings.Fields("timesubmitted videoid starttime endtime length votes views category actiontype hidden shadowhidden uuid username userid"), strings.Fields("votes views category shadowhidden actiontype")
	case "userid":
		return strings.Fields("timesubmitted videoid starttime endtime length votes views category shadowhidden uuid actiontype hidden"), strings.Fields("videoid votes views category shadowhidden uuid actiontype")
	default:
		return strings.Fields("timesubmitted starttime endtime length votes views category shadowhidden uuid username actiontype hidden userid"), strings.Fields("votes views category shadowhidden uuid username user actiontype")
	}
}

type Order struct {
	Key  string
	Desc bool
}

func Sort(raw string, columns []string) Order {
	key := strings.TrimPrefix(raw, "-")
	if !slices.Contains(columns, key) {
		return Order{"timesubmitted", true}
	}
	return Order{key, strings.HasPrefix(raw, "-")}
}

func (o Order) Text() bool {
	switch o.Key {
	case "uuid", "userid", "videoid", "username", "category", "actiontype", "cid":
		return true
	}
	return false
}

func numeric(v any) float64 {
	switch n := v.(type) {
	case int64:
		return float64(n)
	case int:
		return float64(n)
	case float64:
		return n
	}
	n, _ := strconv.ParseFloat(fmt.Sprint(v), 64)
	return n
}

// NULLS LAST in either direction. UUID always breaks ties in ascending order.
func (o Order) Compare(a, b Row) int {
	x, y := a[o.Key], b[o.Key]
	var c int
	switch {
	case x == nil && y != nil:
		return 1
	case x != nil && y == nil:
		return -1
	case x == nil:
	case o.Text():
		c = strings.Compare(x.(string), y.(string))
	default:
		c = cmp.Compare(numeric(x), numeric(y))
	}
	if c == 0 {
		return strings.Compare(a["uuid"].(string), b["uuid"].(string))
	}
	if o.Desc {
		return -c
	}
	return c
}

func Limit(raw string) (float64, bool) {
	n, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	return n, err == nil && !math.IsNaN(n) && !math.IsInf(n, 0)
}

// Filter works on unformatted journal values. Missing measurements cannot
// satisfy a numeric range, including a maximum of zero.
func Filter(rows []Row, q url.Values, keys []string) []Row {
	for _, k := range keys {
		v := q.Get(k)
		if k == "votes" || k == "views" {
			lo, minSet := Limit(q.Get(k + "_min"))
			hi, maxSet := Limit(q.Get(k + "_max"))
			if minSet || maxSet {
				rows = slices.DeleteFunc(rows, func(r Row) bool {
					return r[k] == nil || minSet && numeric(r[k]) < lo || maxSet && numeric(r[k]) > hi
				})
			}
		} else if v != "" {
			rows = slices.DeleteFunc(rows, func(r Row) bool {
				switch k {
				case "category", "actiontype":
					return !slices.Contains(q[k], r[k].(string))
				case "shadowhidden":
					return (numeric(r[k]) >= 1) != (v == "1")
				case "username":
					return r[k] == nil || !strings.Contains(strings.ToLower(r[k].(string)), strings.ToLower(v))
				case "user":
					return r["userid"] != v
				}
				return r[k] != v
			})
		}
	}
	return rows
}
