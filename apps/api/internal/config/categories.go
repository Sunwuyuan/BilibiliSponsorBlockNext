package config

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
)

const lowestPriority = float64(9007199254740991)

var builtins = []struct {
	name     string
	settings object
}{
	{"sponsor", object{"actions": []any{"skip", "mute", "full"}, "sponsorBlock": true, "minimumSkipDuration": float64(1), "fullVideoPriority": float64(0)}},
	{"selfpromo", object{"actions": []any{"skip", "mute", "full"}, "sponsorBlock": true, "fullVideoPriority": float64(2)}},
	{"exclusive_access", object{"actions": []any{"full"}, "sponsorBlock": true, "fullVideoPriority": float64(1)}},
	{"interaction", object{"actions": []any{"skip", "mute"}, "sponsorBlock": true}},
	{"intro", object{"actions": []any{"skip", "mute"}, "sponsorBlock": true}},
	{"outro", object{"actions": []any{"skip", "mute"}, "sponsorBlock": true}},
	{"preview", object{"actions": []any{"skip", "mute"}, "sponsorBlock": true}},
	{"music_offtopic", object{"actions": []any{"skip"}, "sponsorBlock": true}},
	{"filler", object{"actions": []any{"skip", "mute"}, "sponsorBlock": true}},
	{"poi_highlight", object{"actions": []any{"poi"}, "sponsorBlock": true}},
	{"padding", object{"actions": []any{"skip"}, "excludeFromCoverage": true}},
	{"jumpscare", object{"actions": []any{"mute"}}},
}

var categoryName = regexp.MustCompile(`^[a-z][a-z_-]*$`)

func validateName(name string) error {
	if !categoryName.MatchString(name) {
		return fmt.Errorf("Invalid category name: %s", name)
	}
	return nil
}

func validateActions(value any, path string) ([]any, error) {
	values, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("%s must be an array of supported action types", path)
	}
	seen := map[string]bool{}
	actions := []any{}
	for _, v := range values {
		action, _ := v.(string)
		switch action {
		case "skip", "mute", "full", "poi":
		default:
			return nil, fmt.Errorf("%s must be an array of supported action types", path)
		}
		if !seen[action] {
			seen[action] = true
			actions = append(actions, action)
		}
	}
	return actions, nil
}

func applyOverride(def object, value any, path string) error {
	settings, ok := value.(object)
	if !ok {
		return fmt.Errorf("%s must be an object", path)
	}
	for key, v := range settings {
		field := path + "." + key
		switch key {
		case "actions":
			actions, err := validateActions(v, field)
			if err != nil {
				return err
			}
			v = actions
		case "enabled", "sponsorBlock", "excludeFromCoverage":
			if _, ok := v.(bool); !ok {
				return fmt.Errorf("%s must be a boolean", field)
			}
		case "minimumSkipDuration", "fullVideoPriority":
			n, ok := v.(float64)
			if !ok || n < 0 || math.IsNaN(n) || math.IsInf(n, 0) {
				return fmt.Errorf("%s must be a finite non-negative number", field)
			}
		default:
			return fmt.Errorf("Unknown category setting: %s", field)
		}
		def[key] = v
	}
	if _, ok := def["actions"]; !ok {
		return fmt.Errorf("%s.actions is required for a new category", path)
	}
	return nil
}

func resolveCategories(cfg object, fields map[string]json.RawMessage) error {
	defs := object{}
	names := []string{}
	definition := func(name string, enabled bool) object {
		if def, ok := defs[name].(object); ok {
			return def
		}
		def := object{"enabled": enabled, "sponsorBlock": false, "minimumSkipDuration": float64(0), "excludeFromCoverage": false, "fullVideoPriority": lowestPriority}
		defs[name] = def
		names = append(names, name)
		return def
	}
	for _, builtin := range builtins {
		def := definition(builtin.name, true)
		for key, v := range builtin.settings {
			if actions, ok := v.([]any); ok {
				v = append([]any{}, actions...)
			}
			def[key] = v
		}
	}
	var enabled map[string]bool
	if v, ok := cfg["categoryList"]; ok {
		list, ok := v.([]any)
		if !ok {
			return fmt.Errorf("categoryList must be an array of category names")
		}
		enabled = map[string]bool{}
		for _, v := range list {
			name, ok := v.(string)
			if !ok {
				return fmt.Errorf("categoryList must be an array of category names")
			}
			if err := validateName(name); err != nil {
				return err
			}
			enabled[name] = true
		}
	}
	for _, section := range []string{"categorySupport", "categories"} {
		if section == "categories" && enabled != nil {
			for _, name := range names {
				defs[name].(object)["enabled"] = enabled[name]
			}
		}
		v, exists := cfg[section]
		if !exists {
			continue
		}
		settings, ok := v.(object)
		if !ok {
			return fmt.Errorf("%s must be an object", section)
		}
		for _, name := range orderedKeys(fields[section]) {
			if err := validateName(name); err != nil {
				return err
			}
			path := section + "." + name
			if section == "categorySupport" {
				actions, err := validateActions(settings[name], path)
				if err != nil {
					return err
				}
				definition(name, false)["actions"] = actions
				continue
			}
			if err := applyOverride(definition(name, enabled == nil || enabled[name]), settings[name], path); err != nil {
				return err
			}
		}
	}
	for name := range enabled {
		if _, ok := defs[name]; !ok {
			return fmt.Errorf("categoryList contains an undefined category: %s", name)
		}
	}
	list := []any{}
	support := object{}
	for _, name := range names {
		def := defs[name].(object)
		if def["enabled"] == true {
			list = append(list, name)
		}
		support[name] = append([]any{}, def["actions"].([]any)...)
	}
	cfg["categories"], cfg["categoryList"], cfg["categorySupport"] = defs, list, support
	// The ETag signature includes disabled categories in JavaScript declaration order.
	cfg["categoryOrder"] = names
	return nil
}
