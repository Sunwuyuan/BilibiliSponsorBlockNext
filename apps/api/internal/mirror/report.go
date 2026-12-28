package mirror

import (
	"crypto/sha256"
	"fmt"
	"math"
	"unicode/utf16"
)

type object = map[string]any

func section(m object, key string) object { v, _ := m[key].(map[string]any); return v }
func text(m object, key string) string    { v, _ := m[key].(string); return v }
func integer(m object, key string, fallback int64) int64 {
	switch v := m[key].(type) {
	case int:
		return int64(v)
	case int64:
		return v
	case float64:
		return int64(v)
	}
	return fallback
}

func signatureInput(id, timestamp, seq string, raw []byte) []byte {
	return []byte(fmt.Sprintf("BSB-MIRROR-V1\n%s\n%s\n%s\n%x", id, timestamp, seq, sha256.Sum256(raw)))
}

const maxSafe = 1<<53 - 1

func numeric(v any) (float64, bool) {
	n, ok := v.(float64)
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}
func safe(v any) bool    { n, ok := numeric(v); return ok && n >= 0 && n <= maxSafe && n == math.Trunc(n) }
func boolean(v any) bool { _, ok := v.(bool); return ok }
func bounded(max float64) func(any) bool {
	return func(v any) bool { n, ok := numeric(v); return ok && n >= 0 && n <= max }
}
func nullable(m object, k string, check func(any) bool) bool {
	v, ok := m[k]
	return ok && (v == nil || check(v))
}
func pick(m object, keys ...string) object {
	out := object{}
	for _, k := range keys {
		out[k] = m[k]
	}
	return out
}

func normalize(m object, timestamp float64) (object, string) {
	d, data, res, cap := section(m, "dependencies"), section(m, "data"), section(m, "resources"), section(m, "capacity")
	role := text(m, "role")
	commit := text(m, "commit")
	if (role != "mirror" && role != "primary" && role != "community-mirror") ||
		m["version"] != float64(1) || m["reportedAt"] != timestamp || !safe(m["reportedAt"]) ||
		commit == "" || len(utf16.Encode([]rune(commit))) > 128 || !safe(m["uptimeSeconds"]) ||
		d["api"] != true || !boolean(d["postgres"]) || !nullable(d, "redis", boolean) ||
		!nullable(data, "heartbeatUpdatedAt", safe) || !nullable(data, "heartbeatAgeSeconds", bounded(math.MaxFloat64)) ||
		!nullable(data, "stale", boolean) || (data["postgresSyncLagSeconds"] != nil && !bounded(math.MaxFloat64)(data["postgresSyncLagSeconds"])) ||
		!nullable(res, "cpuUsedPercent", bounded(100)) || !nullable(res, "memoryUsedPercent", bounded(100)) ||
		!nullable(res, "diskUsedPercent", bounded(100)) || !nullable(cap, "egressLimitMbps", bounded(100000)) {
		return nil, "invalid_report"
	}
	out := pick(m, "role", "version", "commit", "reportedAt", "uptimeSeconds")
	out["dependencies"] = pick(d, "api", "postgres", "redis")
	out["data"] = pick(data, "heartbeatUpdatedAt", "heartbeatAgeSeconds", "stale", "postgresSyncLagSeconds")
	out["resources"] = pick(res, "cpuUsedPercent", "memoryUsedPercent", "diskUsedPercent")
	out["capacity"] = pick(cap, "egressLimitMbps")
	out["traffic"] = nil
	if m["traffic"] != nil {
		t := section(m, "traffic")
		count, _ := numeric(t["requestCount"])
		start, _ := numeric(t["windowStartedAt"])
		end, _ := numeric(t["windowEndedAt"])
		window, ok := numeric(t["windowSeconds"])
		if !safe(t["requestCount"]) || !safe(t["windowStartedAt"]) || !safe(t["windowEndedAt"]) || !ok || window < 45 || window > 75 || math.Abs((end-start)/1000-window) > 2 || math.Abs(end-timestamp) > 5000 || t["qps1m"] != math.Round(count/window*1000)/1000 {
			return nil, "invalid_traffic_metrics"
		}
		traffic := pick(t, "requestCount", "windowStartedAt", "windowEndedAt", "windowSeconds", "qps1m")
		_, bytesGiven := t["outBytes"]
		_, mbpsGiven := t["egressMbps1m"]
		if bytesGiven || mbpsGiven {
			bytes, _ := numeric(t["outBytes"])
			if !safe(t["outBytes"]) || t["egressMbps1m"] != egress(bytes, window) {
				return nil, "invalid_traffic_metrics"
			}
			traffic["outBytes"] = bytes
			traffic["egressMbps1m"] = t["egressMbps1m"]
		}
		out["traffic"] = traffic
	}
	return out, ""
}
func egress(bytes, seconds float64) float64 { return math.Round((bytes/seconds*8/1e6)*1e6) / 1e6 }
