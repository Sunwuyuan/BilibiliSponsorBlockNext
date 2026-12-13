package mirror

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type cpuTimes struct{ idle, total uint64 }

func cpu() cpuTimes {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuTimes{}
	}
	first, _, _ := strings.Cut(string(data), "\n")
	fields := strings.Fields(first)
	if len(fields) < 5 || fields[0] != "cpu" {
		return cpuTimes{}
	}
	var v cpuTimes
	for i, s := range fields[1:min(9, len(fields))] {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			return cpuTimes{}
		}
		v.total += n
		if i == 3 {
			v.idle = n
		}
	}
	return v
}
func percent(frac float64) float64 { return math.Round(max(0, min(1, frac))*1000) / 10 }
func resources(previous *cpuTimes) object {
	out := pick(nil, "cpuUsedPercent", "memoryUsedPercent", "diskUsedPercent")
	current := cpu()
	if previous.total > 0 && current.total > previous.total && current.idle >= previous.idle {
		out["cpuUsedPercent"] = percent(1 - float64(current.idle-previous.idle)/float64(current.total-previous.total))
	}
	*previous = current
	data, _ := os.ReadFile("/proc/meminfo")
	mem := map[string]float64{}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) > 1 && (f[0] == "MemTotal:" || f[0] == "MemFree:") {
			mem[f[0]], _ = strconv.ParseFloat(f[1], 64)
		}
	}
	if free, ok := mem["MemFree:"]; ok && mem["MemTotal:"] > 0 {
		out["memoryUsedPercent"] = percent(1 - free/mem["MemTotal:"])
	}
	var disk syscall.Statfs_t
	if syscall.Statfs("/", &disk) == nil && disk.Blocks > 0 {
		out["diskUsedPercent"] = percent(1 - float64(disk.Bavail)/float64(disk.Blocks))
	}
	return out
}

type sample struct {
	requests, bytes, loaded, wall float64
	at                            time.Time
}

func counters(ctx context.Context, cfg object) (*sample, error) {
	endpoint := text(cfg, "url")
	if endpoint == "" {
		endpoint = "http://127.0.0.1:9913/vts/format/json"
	}
	req, err := http.NewRequestWithContext(ctx, "GET", endpoint, nil)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{DisableKeepAlives: true}
	if path := text(cfg, "socketPath"); path != "" {
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		}
	}
	client := http.Client{Transport: transport, Timeout: 2 * time.Second, CheckRedirect: noRedirect}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 {
		return nil, err
	}
	var data object
	if err = json.Unmarshal(raw, &data); err != nil {
		return nil, err
	}
	at := start.Add(time.Since(start) / 2)
	loaded, _ := numeric(data["loadMsec"])
	wall, _ := numeric(data["nowMsec"])
	_, version := data["moduleVersion"].(string)
	if !safe(data["loadMsec"]) || loaded <= 0 || !safe(data["nowMsec"]) || wall <= 0 || !version {
		return nil, nil
	}
	v := &sample{loaded: loaded, wall: wall, at: at}
	zone := section(section(data, "filterZones"), "bsb_api_total")
	if raw, exists := zone["api"]; exists {
		api, _ := raw.(object)
		if !safe(api["outBytes"]) || (api["requestCounter"] != nil && !safe(api["requestCounter"])) {
			return nil, nil
		}
		v.requests, _ = numeric(api["requestCounter"])
		v.bytes, _ = numeric(api["outBytes"])
	}
	return v, nil
}
func traffic(ctx context.Context, cfg object, previous **sample) object {
	prev := *previous
	*previous = nil
	if cfg["enabled"] != true {
		return nil
	}
	curr, _ := counters(ctx, cfg)
	*previous = curr
	if curr == nil || prev == nil || curr.loaded != prev.loaded {
		return nil
	}
	elapsed := curr.at.Sub(prev.at).Seconds()
	count, bytes := curr.requests-prev.requests, curr.bytes-prev.bytes
	if elapsed < 45 || elapsed > 75 || count < 0 || bytes < 0 || math.Abs((curr.wall-prev.wall)/1000-elapsed) > 2 {
		return nil
	}
	window := math.Round(elapsed*1000) / 1000
	return object{"requestCount": count, "outBytes": bytes, "windowStartedAt": prev.wall, "windowEndedAt": curr.wall, "windowSeconds": window, "qps1m": math.Round(count/window*1000) / 1000, "egressMbps1m": egress(bytes, window)}
}
