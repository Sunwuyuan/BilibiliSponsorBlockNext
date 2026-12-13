package segments

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var listKey = regexp.MustCompile(`^(category|categories|actionType|actionTypes|UUID|UUIDs)(?:\[(0|[1-9][0-9]{0,2})?\])?$`)

// Express's extended parser groups repeated spellings first, then merges the
// groups in first-seen order. UUID lookup and its ten-entry limit observe it.
func listQuery(u *url.URL) url.Values {
	q := u.Query()
	type field struct {
		key, index string
		bracket    bool
		values     []string
	}
	byName := map[string][]field{}
	seen := map[string]bool{}
	for part := range strings.SplitSeq(u.RawQuery, "&") {
		raw, _, _ := strings.Cut(part, "=")
		key, err := url.QueryUnescape(raw)
		if err != nil || seen[key] {
			continue
		}
		seen[key] = true
		m := listKey.FindStringSubmatch(key)
		if m == nil || !q.Has(key) {
			continue
		}
		byName[m[1]] = append(byName[m[1]], field{key, m[2], key != m[1], q[key]})
	}
	for name, fields := range byName {
		// A scalar empty string is falsy in JS. An array containing it is truthy.
		if len(fields) == 1 && !fields[0].bracket && len(fields[0].values) == 1 {
			if fields[0].values[0] == "" {
				q[name] = nil
			}
			continue
		}
		var slots []*string
		scalar := false
		for i, f := range fields {
			delete(q, f.key)
			values := f.values
			start := 0
			if !f.bracket && len(values) == 1 && i > 0 {
				if values[0] != "" {
					slots = append(slots, &values[0])
				}
				continue
			}
			if f.index != "" {
				start, _ = strconv.Atoi(f.index)
				values = []string{strings.Join(values, ",")}
			}
			if scalar {
				start += len(slots)
				scalar = false
			}
			for j := range values {
				at := start + j
				if at >= len(slots) {
					slots = append(slots, make([]*string, at-len(slots)+1)...)
				}
				if slots[at] != nil {
					slots = append(slots, &values[j])
				} else {
					slots[at] = &values[j]
				}
			}
			scalar = i == 0 && !f.bracket && len(values) == 1
		}
		var merged []string
		for _, v := range slots {
			if v != nil {
				merged = append(merged, *v)
			}
		}
		// The plural parameters go through JSON.parse, which coerces an array to
		// its comma-joined string. Singular parameters take the array directly.
		if name == "categories" || name == "actionTypes" || name == "UUIDs" {
			merged = []string{strings.Join(merged, ",")}
		}
		q[name] = merged
	}
	return q
}
