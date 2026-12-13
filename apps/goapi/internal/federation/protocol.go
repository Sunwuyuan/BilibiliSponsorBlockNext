package federation

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

type obj = map[string]any

const prefix = "/api/federation"
const protocolVersion = 1
const eventVersion = 1

const upgradeRequired = "unsupported version"
const forkDetected = "head mismatch"
const rollbackDetected = "height decreased"

type integrityFailure string

func verifyIntegrity(ok bool, reason string) {
	if !ok {
		panic(integrityFailure(reason))
	}
}

func checkFormat(b obj) {
	// Original v1 events have no format field. Never rewrite signed history.
	if v, ok := b["format"]; ok && number(v) != eventVersion {
		panic(upgradeRequired)
	}
}

const official = "https://bsb.wuyuan.dev"
const maxInt = 1<<53 - 1

var publicID = regexp.MustCompile(`^[0-9a-f]{64}$`)
var uuid = regexp.MustCompile(`^[\w-]{1,128}$`)
var youtube = regexp.MustCompile(`^[\w-]{11}$`)
var video = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)
var cid = regexp.MustCompile(`^[0-9]{0,32}$`)
var host = regexp.MustCompile(`^[a-z0-9.-]+$`)
var loopback = regexp.MustCompile(`^http://(localhost|127\.0\.0\.1)(:[0-9]+)?$`)
var numericHostEnd = regexp.MustCompile(`^(?:[0-9]+|0x[0-9a-f]*)$`)
var invalid = errors.New("invalid federation data")

func check(ok bool) {
	if !ok {
		panic(invalid)
	}
}
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
func text(x any) string { s, _ := x.(string); return s }
func number(x any) int64 {
	switch v := x.(type) {
	case float64:
		check(!math.IsNaN(v) && math.Abs(v) <= maxInt && math.Trunc(v) == v)
		return int64(v)
	case int64:
		check(v >= -maxInt && v <= maxInt)
		return v
	case int:
		return int64(v)
	}
	panic(invalid)
}
func origin(s string) bool {
	u, e := url.Parse(s)
	if e != nil || u.Scheme != "https" || len(u.Host) > 253 || !host.MatchString(u.Host) || s != "https://"+u.Host {
		return false
	}
	labels := strings.Split(strings.TrimSuffix(u.Host, "."), ".")
	if numericHostEnd.MatchString(labels[len(labels)-1]) {
		ip, err := netip.ParseAddr(u.Host)
		return err == nil && ip.Is4() && ip.String() == u.Host
	}
	return true
}
func localOrigin(s string) bool {
	if !loopback.MatchString(s) {
		return false
	}
	u, e := url.Parse(s)
	if e != nil {
		return false
	}
	port := u.Port()
	if port == "" {
		return true
	}
	n, e := strconv.ParseUint(port, 10, 16)
	return e == nil && n != 80 && strconv.FormatUint(n, 10) == port
}
func digest(s string) string    { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func account(key string) string { return digest("BSB/decentration/account/v1\x00" + key) }

// JSON.stringify leaves HTML, U+2028 and U+2029 unescaped and sorts keys by UTF-16 in the protocol.
func quote(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 32 {
				b.WriteString(`\u00`)
				b.WriteString(hex.EncodeToString([]byte{byte(r)}))
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}
func canonical(x any) string {
	switch v := x.(type) {
	case string:
		return quote(v)
	case obj:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			a, b := utf16.Encode([]rune(keys[i])), utf16.Encode([]rune(keys[j]))
			for n := 0; n < len(a) && n < len(b); n++ {
				if a[n] != b[n] {
					return a[n] < b[n]
				}
			}
			return len(a) < len(b)
		})
		parts := make([]string, len(keys))
		for i, k := range keys {
			parts[i] = quote(k) + ":" + canonical(v[k])
		}
		return "{" + strings.Join(parts, ",") + "}"
	case []any:
		parts := make([]string, len(v))
		for i, it := range v {
			parts[i] = canonical(it)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case []string:
		a := make([]any, len(v))
		for i, s := range v {
			a[i] = s
		}
		return canonical(a)
	case float64:
		if v == 0 {
			return "0"
		}
	case int64:
		return strconv.FormatInt(v, 10)
	}
	return string(must(json.Marshal(x)))
}
func parse(raw []byte) (any, error) { var v any; e := json.Unmarshal(raw, &v); return v, e }
func decode(raw []byte) any         { return must(parse(raw)) }
func message(kind string, data obj) []byte {
	return []byte("bsb-federation/1/" + kind + "\x00" + canonical(data))
}
func sign(key ed25519.PrivateKey, kind string, data obj) string {
	return hex.EncodeToString(ed25519.Sign(key, message(kind, data)))
}
func valid(key, kind string, data obj, sig any) bool {
	s := text(sig)
	if !publicID.MatchString(key) || len(s) != 128 || strings.ToLower(s) != s {
		return false
	}
	raw, e := hex.DecodeString(s)
	return e == nil && ed25519.Verify(must(hex.DecodeString(key)), message(kind, data), raw)
}
func bounded(x any, n int) bool { s, ok := x.(string); return ok && len(utf16.Encode([]rune(s))) <= n }
func validate(b obj) {
	checkFormat(b)
	d := b["data"].(obj)
	user := text(b["user"])
	check(publicID.MatchString(user) || user == "PORT")
	switch b["kind"] {
	case "link", "derived":
		key := text(d["key"])
		check(len(d) == 2)
		verifyIntegrity(valid(key, text(b["kind"]), obj{"origin": b["origin"], "user": user, "key": key}, d["acceptance"]), "invalid binding signature")
	case "name":
		check(len(d) == 1 && bounded(d["name"], 128))
	case "withdraw", "unport":
		check(len(d) == 1 && uuid.MatchString(text(d["uuid"])))
	case "port":
		_, ok := d["cid"].(string)
		check(len(d) == 5 && ok && cid.MatchString(text(d["cid"])) && uuid.MatchString(text(d["uuid"])) && video.MatchString(text(d["video"])) && youtube.MatchString(text(d["youtube"])))
		number(d["votes"])
	case "segment":
		check(len(d) == 8 && uuid.MatchString(text(d["uuid"])) && bounded(d["video"], 128) && bounded(d["cid"], 32) && bounded(d["action"], 32) && bounded(d["category"], 64))
		for _, k := range []string{"start", "end"} {
			v, ok := d[k].(float64)
			check(ok && !math.IsNaN(v) && !math.IsInf(v, 0))
		}
		number(d["votes"])
	default:
		panic(invalid)
	}
}
func jsonBytes(v any) []byte { return bytes.TrimSpace(must(json.Marshal(v))) }
