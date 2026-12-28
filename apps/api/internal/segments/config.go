package segments

import (
	"encoding/json"
	"math"
	"net/url"
	"regexp"
	"slices"
)

type category struct {
	Actions           []string
	Enabled           bool
	FullVideoPriority float64
}

func categories(cfg map[string]any) map[string]category {
	defaults := map[string][]string{"sponsor": {"skip", "mute", "full"}, "selfpromo": {"skip", "mute", "full"}, "exclusive_access": {"full"}, "interaction": {"skip", "mute"}, "intro": {"skip", "mute"}, "outro": {"skip", "mute"}, "preview": {"skip", "mute"}, "music_offtopic": {"skip"}, "filler": {"skip", "mute"}, "poi_highlight": {"poi"}, "padding": {"skip"}, "jumpscare": {"mute"}}
	var overrides struct {
		CategoryList    []string
		CategorySupport map[string][]string
		Categories      map[string]json.RawMessage
	}
	raw, _ := json.Marshal(cfg)
	_ = json.Unmarshal(raw, &overrides)
	result := map[string]category{}
	priorities := map[string]float64{"sponsor": 0, "exclusive_access": 1, "selfpromo": 2}
	for name, actions := range defaults {
		p, ok := priorities[name]
		if !ok {
			p = math.MaxFloat64
		}
		result[name] = category{actions, true, p}
	}
	for name, actions := range overrides.CategorySupport {
		c, ok := result[name]
		if !ok {
			c.FullVideoPriority = math.MaxFloat64
		}
		c.Actions = actions
		result[name] = c
	}
	for name, raw := range overrides.Categories {
		c, ok := result[name]
		if !ok {
			c = category{Enabled: true, FullVideoPriority: math.MaxFloat64}
		}
		if overrides.CategoryList != nil {
			c.Enabled = slices.Contains(overrides.CategoryList, name)
		}
		_ = json.Unmarshal(raw, &c)
		result[name] = c
	}
	if overrides.CategoryList != nil {
		for name, c := range result {
			if _, ok := overrides.Categories[name]; !ok {
				c.Enabled = slices.Contains(overrides.CategoryList, name)
				result[name] = c
			}
		}
	}
	return result
}

var token = regexp.MustCompile(`^[a-z|_-]*$`)

func filter(q url.Values, single, plural string, allowed []string) ([]string, []string) {
	var errs []string
	if q.Has(single) && q.Has(plural) {
		errs = append(errs, "Conflicting "+single+" parameters.")
	}
	values := allowed
	valid := true
	if len(q[plural]) != 0 {
		var arr []any
		valid = len(q[plural]) == 1 && json.Unmarshal([]byte(q.Get(plural)), &arr) == nil && arr != nil
		values = nil
		for _, item := range arr {
			s, ok := item.(string)
			if !ok {
				valid = false
			}
			values = append(values, s)
		}
	} else if len(q[single]) != 0 {
		values = q[single]
	}
	for _, v := range values {
		if !token.MatchString(v) {
			valid = false
		}
	}
	if !valid {
		errs = append(errs, plural+" parameter does not match format requirements.")
	} else if len(values) == 0 && (q.Has(single) || q.Has(plural)) {
		errs = append(errs, "No valid "+plural+" provided.")
	} else {
		for _, v := range values {
			if !slices.Contains(allowed, v) {
				errs = append(errs, "Unknown "+single+" provided.")
				break
			}
		}
	}
	return values, errs
}
