package cid

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
)

// CID_PREVIEW_TEST_REDIS_URL must point at a disposable Redis instance. The
// test deliberately triggers the same ten-minute cooldown as a real report.
func TestRemotePreviewHTTPS(t *testing.T) {
	redisURL := os.Getenv("CID_PREVIEW_TEST_REDIS_URL")
	if redisURL == "" {
		t.Skip("requires isolated Redis")
	}
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, image.NewRGBA(image.Rect(0, 0, 80, 45))); err != nil {
		t.Fatal(err)
	}
	var requests atomic.Int32
	cdn := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.TLS == nil || r.ProtoMajor != 1 || r.Host != "bimp.hdslb.com" || r.Header.Get("Referer") != "https://www.bilibili.com/" {
			t.Error("unexpected CDN request")
		}
		w.Write(pngData.Bytes())
	}))
	defer cdn.Close()
	var tunnels atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" || r.Host != "bimp.hdslb.com:443" {
			http.Error(w, "unexpected target", 400)
			return
		}
		peer, err := net.Dial("tcp", cdn.Listener.Addr().String())
		if err != nil {
			http.Error(w, "upstream", 502)
			return
		}
		defer peer.Close()
		client, writer, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		tunnels.Add(1)
		writer.WriteString("HTTP/1.1 200 OK\r\n\r\n")
		writer.Flush()
		go io.Copy(peer, client)
		io.Copy(client, peer)
	}))
	defer proxy.Close()
	roots := x509.NewCertPool()
	roots.AddCert(cdn.Certificate())
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: roots, ServerName: "example.com", MinVersion: tls.VersionTLS12}
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == "bimp.hdslb.com:443" {
			return nil, syscall.ECONNRESET
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	previous := http.DefaultTransport
	http.DefaultTransport = transport
	defer func() { http.DefaultTransport = previous }()
	var blocked atomic.Bool
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/x/player/videoshot" || r.URL.Query().Get("cid") != "123" || r.URL.Query().Get("index") != "1" {
			t.Error("unexpected API request")
		}
		if blocked.Load() {
			w.WriteHeader(429)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": testPreviewLayout()})
	}))
	defer api.Close()
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blocked.Load() {
			w.WriteHeader(429)
			return
		}
		w.WriteHeader(404)
	}))
	defer primary.Close()
	cfg := map[string]any{"bilibiliApiURL": primary.URL, "bilibiliFallbackApiURL": api.URL, "redis": map[string]any{"enabled": true, "url": redisURL}, "cidReplacement": map[string]any{"cdnTLSMaxVersion": "TLSv1.3", "cdnFallbackProxyURL": proxy.URL}}
	p, err := FetchFingerprint(context.Background(), cfg, "BV1xx411c7mD", "123", 300)
	if err != nil || !validPreview(p) || requests.Load() != 2 || tunnels.Load() != 1 {
		t.Fatalf("fetch: frames=%d, requests=%d, err=%v", len(p.Frames), requests.Load(), err)
	}
	blocked.Store(true)
	for i := 0; i < 2; i++ {
		_, err = FetchFingerprint(context.Background(), cfg, "BV1xx411c7mD", "123", 300)
		if err == nil || !strings.Contains(err.Error(), "bilibili_rate_limited") {
			t.Fatalf("cooldown error: %v", err)
		}
	}
	if requests.Load() != 2 {
		t.Fatal("unexpected requests after cooldown", requests.Load())
	}
}

func TestPreviewManifestRejection(t *testing.T) {
	for _, raw := range []string{"file:///a", "https://user@i0.hdslb.com/a", "http://i0.hdslb.com:444/a", "https://i0.hdslb.com.evil/a"} {
		if _, err := previewURL(raw); err == nil {
			t.Fatal(raw)
		}
	}
	for _, modify := range []func(*previewLayout){func(l *previewLayout) { l.Width = 1 << 30 }, func(l *previewLayout) { l.Images = []string{"//i.hdslb.com/a", "https://i.hdslb.com/a"}; l.Cols = 3 }, func(l *previewLayout) { l.Index = json.RawMessage(`[0,0,1,2]`) }, func(l *previewLayout) { l.Images = []string{"http://elsewhere.invalid/a"} }} {
		l := testPreviewLayout()
		modify(&l)
		manifest, _ := json.Marshal(l)
		_, err := fingerprintFromManifest(context.Background(), manifest, 300, func(string, int) ([]byte, error) { t.Fatal("unexpected download"); return nil, nil })
		if err == nil {
			t.Fatal("accepted invalid manifest")
		}
	}
}

func testPreviewLayout() previewLayout {
	index := []int{0}
	for i := 0; i < 25; i++ {
		index = append(index, 5*i)
	}
	raw, _ := json.Marshal(index)
	return previewLayout{Cols: 5, Rows: 5, Width: 16, Height: 9, Index: raw, Images: []string{"//bimp.hdslb.com/a"}}
}

// Compare actual sheet bytes against the TypeScript pipeline, including the
// frame order and binary index fallback. Node and Sharp are test-only.
func TestRemotePreviewSharp(t *testing.T) {
	for _, tool := range []string{"node", "vips", "vipsheader"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " unavailable")
		}
	}
	if err := exec.Command("node", "-e", `require('sharp')`).Run(); err != nil {
		t.Skip("Sharp unavailable")
	}
	dir := t.TempDir()
	const generate = `const fs=require('fs'),sharp=require('sharp');(async()=>{
 for(const format of ['png','jpeg','webp']) for(const channels of [3,4]) for(const [cw,ch] of [[16,9],[32,18],[80,45],[47,23]]) {
 const width=cw*5,height=ch*5,raw=Buffer.alloc(width*height*channels);
 for(let i=0;i<raw.length;i++)raw[i]=(i*17+Math.floor(i/91))%256;
 const sheet=await sharp(raw,{raw:{width,height,channels}})[format]().toBuffer();
 const path=process.argv[1]+'/'+format+'-'+channels+'-'+cw+'-'+ch;
 fs.writeFileSync(path,sheet); fs.writeFileSync(path+'.rgb',await sharp(sheet).resize(80,45,{fit:'fill',kernel:'lanczos3'}).removeAlpha().toColourspace('srgb').raw().toBuffer());
 }})().catch(e=>{console.error(e);process.exit(1)});`
	if out, err := exec.Command("node", "-e", generate, dir).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	for _, format := range []string{"png", "jpeg", "webp"} {
		for _, channels := range []int{3, 4} {
			for _, size := range [][2]int{{16, 9}, {32, 18}, {80, 45}, {47, 23}} {
				name := format + "-" + strconv.Itoa(channels) + "-" + strconv.Itoa(size[0]) + "-" + strconv.Itoa(size[1])
				t.Run(name, func(t *testing.T) {
					l := testPreviewLayout()
					l.Width, l.Height = size[0], size[1]
					l.Index = nil
					l.PVData = "//i.hdslb.com/index"
					manifest, _ := json.Marshal(l)
					path := filepath.Join(dir, name)
					expected, err := os.ReadFile(path + ".rgb")
					if err != nil {
						t.Fatal(err)
					}
					p, err := fingerprintFromManifest(context.Background(), manifest, 300, func(url string, limit int) ([]byte, error) {
						switch url {
						case "https://i.hdslb.com/index":
							if limit != 8192 {
								t.Fatal(limit)
							}
							b := make([]byte, 52)
							for i := 0; i < 25; i++ {
								binary.BigEndian.PutUint16(b[(i+1)*2:], uint16(i*5))
							}
							return b, nil
						case "https://bimp.hdslb.com/a":
							if limit != 4<<20 {
								t.Fatal(limit)
							}
							return os.ReadFile(path)
						default:
							t.Fatalf("unexpected URL %s", url)
							return nil, nil
						}
					})
					if err != nil {
						t.Fatal(err)
					}
					if !validPreview(p) || len(p.Frames) != 25 {
						t.Fatal("invalid fingerprint")
					}
					for i, f := range p.Frames {
						if f.Time != float64(i*5) {
							t.Fatal("timestamp", i, f.Time)
						}
						for y := 0; y < 9; y++ {
							off := ((i/5*9+y)*80 + i%5*16) * 3
							if !bytes.Equal(f.Pixels[y*48:(y+1)*48], expected[off:off+48]) {
								t.Fatalf("RGB differs at frame %d row %d", i, y)
							}
						}
					}
				})
			}
		}
	}
}
