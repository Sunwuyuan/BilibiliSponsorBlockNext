package config

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
)

//go:embed defaults.json
var defaultsJSON []byte

type object = map[string]any

// Load resolves the configuration file against the process environment.
func Load(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg, defaults object
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if cfg == nil {
		return nil, fmt.Errorf("%s must contain an object", path)
	}
	if err := json.Unmarshal(defaultsJSON, &defaults); err != nil {
		return nil, err
	}
	migrate(cfg)
	addDefaults(cfg, defaults)
	if cfg["redis"] == nil {
		return nil, fmt.Errorf("redis must be an object")
	}
	loadEnv(cfg, "")
	migrate(cfg)
	// JSON object order determines the public categoryList for custom categories.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, err
	}
	if err := resolveCategories(cfg, fields); err != nil {
		return nil, err
	}
	switch cfg["mode"] {
	case "", "development", "test", "production", "init-db-and-exit", "rebsb-bridge":
	case "mirror", "community-mirror":
		cfg["readOnly"], cfg["createDatabaseIfNotExist"], cfg["userCounterURL"] = true, false, nil
		for _, key := range []string{"crons", "dumpDatabase", "cloudflareCache"} {
			if settings, ok := cfg[key].(object); ok {
				settings["enabled"] = false
			} else if truthy(cfg[key]) {
				return nil, fmt.Errorf("%s must be an object", key)
			}
		}
	default:
		return nil, fmt.Errorf("Unsupported service mode: %v", cfg["mode"])
	}
	return cfg, nil
}

func addDefaults(cfg, defaults object) {
	for key, value := range defaults {
		current, ok := cfg[key]
		if !ok {
			cfg[key] = value
			continue
		}
		child, ok := current.(object)
		nested, isObject := value.(object)
		if ok && isObject {
			addDefaults(child, nested)
		}
	}
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case string:
		return v != ""
	case bool:
		return v
	case float64:
		return v != 0 && !math.IsNaN(v)
	default:
		return true
	}
}

func migrate(cfg object) {
	redis, _ := cfg["redis"].(object)
	if truthy(redis["host"]) || truthy(redis["port"]) {
		socket := object{}
		for _, key := range []string{"host", "port"} {
			if v, ok := redis[key]; ok {
				socket[key] = v
			}
		}
		redis["socket"] = socket
	}
	if v, ok := redis["enable_offline_queue"]; ok {
		cfg["disableOfflineQueue"] = !truthy(v)
	}
	socket, _ := redis["socket"].(object)
	if _, ok := redis["enabled"]; !ok && truthy(socket["host"]) {
		redis["enabled"] = true
	}
	postgres, _ := cfg["postgres"].(object)
	if _, ok := postgres["enabled"]; !ok && truthy(postgres["user"]) {
		postgres["enabled"] = true
	}
	status, _ := cfg["mirrorStatus"].(object)
	reporter, _ := status["reporter"].(object)
	if text, ok := reporter["collectors"].(string); ok {
		collectors := []any{}
		for _, item := range strings.Split(text, ",") {
			if v := strings.TrimSpace(item); v != "" {
				collectors = append(collectors, v)
			}
		}
		reporter["collectors"] = collectors
	}
}

var decimal = regexp.MustCompile(`^[+-]?(?:(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|Infinity)$`)
var radixNumber = regexp.MustCompile(`^0(?:[xX][0-9a-fA-F]+|[bB][01]+|[oO][0-7]+)$`)

func loadEnv(cfg object, prefix string) {
	for key, value := range cfg {
		name := prefix + key
		if child, ok := value.(object); ok {
			loadEnv(child, name+"_")
			continue
		}
		raw := os.Getenv(name)
		if raw == "" {
			continue
		}
		trimmed := strings.TrimSpace(raw)
		switch {
		case decimal.MatchString(trimmed):
			cfg[key], _ = strconv.ParseFloat(trimmed, 64)
		case trimmed == "":
			cfg[key] = math.NaN()
		case radixNumber.MatchString(trimmed):
			cfg[key] = float64(0) // Number accepts radix prefixes, then parseFloat stops at the prefix.
		case strings.EqualFold(raw, "true") || strings.EqualFold(raw, "false"):
			cfg[key] = raw == "true"
		case key == "newLeafURLs":
			cfg[key] = []any{raw}
		default:
			cfg[key] = raw
		}
	}
}

// orderedKeys reads keys of an already validated JSON object in source order.
func orderedKeys(raw json.RawMessage) []string {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	_, _ = decoder.Token()
	var names []string
	seen := map[string]bool{}
	for decoder.More() {
		token, _ := decoder.Token()
		name := token.(string)
		if !seen[name] {
			names = append(names, name)
			seen[name] = true
		}
		var skip json.RawMessage
		_ = decoder.Decode(&skip)
	}
	return names
}
