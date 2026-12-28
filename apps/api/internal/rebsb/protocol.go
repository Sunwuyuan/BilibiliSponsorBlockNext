package rebsb

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	uuidRE  = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
	nonceRE = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type NodeIdentity struct {
	ID      string             `json:"id"`
	Public  string             `json:"publicKey"`
	Private string             `json:"privateKey"`
	Key     ed25519.PrivateKey `json:"-"`
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func NodeIDFromPublicPEM(pubPEM string) string {
	h := sha256Hex([]byte(pubPEM))
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// encodeJSON matches BilibiliSponsorBlock/server's encode(): no HTML escaping and no trailing newline.
func encodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

func LoadOrCreateIdentity(dir string) (NodeIdentity, error) {
	var n NodeIdentity
	if err := os.MkdirAll(dir, 0700); err != nil {
		return n, err
	}
	file := filepath.Join(dir, "identity.json")
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		pub, priv, genErr := ed25519.GenerateKey(rand.Reader)
		if genErr != nil {
			return n, genErr
		}
		pubDER, mErr := x509.MarshalPKIXPublicKey(pub)
		if mErr != nil {
			return n, mErr
		}
		privDER, pErr := x509.MarshalPKCS8PrivateKey(priv)
		if pErr != nil {
			return n, pErr
		}
		n.Public = string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}))
		n.Private = string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}))
		n.ID = NodeIDFromPublicPEM(n.Public)
		encoded, eErr := encodeJSON(n)
		if eErr != nil {
			return n, eErr
		}
		f, oErr := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(oErr, os.ErrExist) {
			return LoadOrCreateIdentity(dir)
		}
		if oErr != nil {
			return n, oErr
		}
		_, wErr := f.Write(encoded)
		cErr := f.Close()
		if wErr != nil {
			return n, wErr
		}
		if cErr != nil {
			return n, cErr
		}
		raw = encoded
	} else if err != nil {
		return n, err
	}

	if err := json.Unmarshal(raw, &n); err != nil || NodeIDFromPublicPEM(n.Public) != n.ID {
		return n, errors.New("invalid mirror identity.json")
	}
	privBlock, _ := pem.Decode([]byte(n.Private))
	pubBlock, _ := pem.Decode([]byte(n.Public))
	if privBlock == nil || pubBlock == nil {
		return n, errors.New("invalid PEM in mirror identity.json")
	}
	privAny, err := x509.ParsePKCS8PrivateKey(privBlock.Bytes)
	if err != nil {
		return n, err
	}
	pubAny, err := x509.ParsePKIXPublicKey(pubBlock.Bytes)
	if err != nil {
		return n, err
	}
	privKey, ok1 := privAny.(ed25519.PrivateKey)
	pubKey, ok2 := pubAny.(ed25519.PublicKey)
	if !ok1 || !ok2 || !bytes.Equal(privKey.Public().(ed25519.PublicKey), pubKey) {
		return n, errors.New("mismatched key pair in mirror identity.json")
	}
	n.Key = privKey
	return n, nil
}

func ValidMirrorToken(token string) bool {
	id, secret, found := strings.Cut(token, ".")
	if !found || !uuidRE.MatchString(id) || len(secret) != base64.RawURLEncoding.EncodedLen(32) {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	return err == nil && len(decoded) == 32
}

func MirrorSignatureInput(method, requestURI, timestamp string, body []byte) ([]byte, error) {
	rawBody := json.RawMessage("null")
	if len(body) > 0 && method != http.MethodGet {
		rawBody = json.RawMessage(body)
	}
	return encodeJSON([]any{method, requestURI, timestamp, rawBody})
}

func SignMirrorRequest(key ed25519.PrivateKey, method, requestURI, timestamp string, body []byte) (string, error) {
	msg, err := MirrorSignatureInput(method, requestURI, timestamp, body)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(ed25519.Sign(key, msg)), nil
}

func BuildChallengeResponse(node NodeIdentity, nonce string, healthy, ready bool) ([]byte, error) {
	if !nonceRE.MatchString(nonce) {
		return nil, errors.New("invalid challenge nonce")
	}
	healthRaw, err := encodeJSON(map[string]any{
		"healthy":  healthy,
		"protocol": 3,
		"ready":    ready,
		"role":     "mirror",
	})
	if err != nil {
		return nil, err
	}
	sigMsg, err := encodeJSON([]any{nonce, node.ID, json.RawMessage(healthRaw)})
	if err != nil {
		return nil, err
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(node.Key, sigMsg))
	return encodeJSON(map[string]any{
		"health":    json.RawMessage(healthRaw),
		"id":        node.ID,
		"signature": sig,
	})
}

type UpstreamHTTPStatus int

func (s UpstreamHTTPStatus) Error() string {
	return fmt.Sprintf("upstream mirror HTTP %d", int(s))
}

type SchemaVersions struct {
	Public  string `json:"public"`
	Private string `json:"private"`
}

type ReportReply struct {
	Epoch    string         `json:"epoch"`
	Protocol int            `json:"protocol"`
	Versions SchemaVersions `json:"versions"`
}

type SnapshotManifest struct {
	ID        string          `json:"id"`
	Protocol  int             `json:"protocol"`
	Format    string          `json:"format"`
	Epoch     string          `json:"epoch"`
	Cursor    string          `json:"cursor"`
	Included  []string        `json:"includedTransactions"`
	Versions  SchemaVersions  `json:"versions"`
	CreatedAt string          `json:"createdAt"`
	SHA       string          `json:"sha256"`
	Bytes     int64           `json:"bytes"`
	Tables    map[string]any  `json:"tables"`
}

type ChangeEvent struct {
	Sequence    string `json:"sequence"`
	Transaction string `json:"transaction"`
	Digest      string `json:"digest"`
	Payload     string `json:"payload"`
	Chunk       string `json:"chunk"`
	Offset      int    `json:"offset"`
	NextOffset  int    `json:"nextOffset"`
	Complete    bool   `json:"complete"`
}

type ChangesPage struct {
	Epoch     string        `json:"epoch"`
	HighWater string        `json:"highWater"`
	Events    []ChangeEvent `json:"events"`
	Event     *ChangeEvent  `json:"event"`
}

type UpstreamClient struct {
	PrimaryURL string
	Token      string
	Node       NodeIdentity
	HTTP       *http.Client
	MaxBytes   int64
}

func NewUpstreamClient(primaryURL, token string, node NodeIdentity, httpClient *http.Client) *UpstreamClient {
	if httpClient == nil {
		httpClient = &http.Client{
			Transport: &http.Transport{
				MaxIdleConnsPerHost:   4,
				IdleConnTimeout:       time.Minute,
				TLSHandshakeTimeout:   10 * time.Second,
				ResponseHeaderTimeout: 45 * time.Second,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	return &UpstreamClient{
		PrimaryURL: strings.TrimRight(primaryURL, "/"),
		Token:      token,
		Node:       node,
		HTTP:       httpClient,
		MaxBytes:   4 << 20,
	}
}

func (c *UpstreamClient) do(ctx context.Context, pathWithQuery string, body any, dst io.Writer, expectedBytes int64) ([]byte, error) {
	if !strings.HasPrefix(pathWithQuery, "/api/mirror/") {
		return nil, errors.New("invalid mirror API path")
	}
	method := http.MethodGet
	var payload []byte
	var err error
	if body != nil {
		method = http.MethodPost
		payload, err = encodeJSON(body)
		if err != nil {
			return nil, err
		}
	}
	timeout := 45 * time.Second
	if dst != nil {
		timeout = time.Hour
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, method, c.PrimaryURL+pathWithQuery, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
	sig, err := SignMirrorRequest(c.Node.Key, method, req.URL.RequestURI(), ts, payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Mirror-ID", c.Node.ID)
	req.Header.Set("X-Mirror-Time", ts)
	req.Header.Set("X-Mirror-Signature", sig)
	if c.Token != "" && !strings.HasPrefix(pathWithQuery, "/api/mirror/challenge") {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		return nil, UpstreamHTTPStatus(res.StatusCode)
	}
	if dst != nil {
		n, copyErr := io.Copy(dst, io.LimitReader(res.Body, expectedBytes+1))
		if copyErr != nil {
			return nil, copyErr
		}
		if n != expectedBytes {
			return nil, fmt.Errorf("snapshot byte length mismatch: got %d, want %d", n, expectedBytes)
		}
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, c.MaxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > c.MaxBytes {
		return nil, errors.New("upstream mirror response exceeds size limit")
	}
	return raw, nil
}

func (c *UpstreamClient) Report(ctx context.Context, name, publicURL string, status map[string]any) (ReportReply, error) {
	var out ReportReply
	raw, err := c.do(ctx, "/api/mirror/report", map[string]any{
		"id":        c.Node.ID,
		"name":      name,
		"url":       publicURL,
		"publicKey": c.Node.Public,
		"status":    status,
	}, nil, 0)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, err
	}
	if out.Protocol != 3 || !uuidRE.MatchString(out.Epoch) {
		return out, fmt.Errorf("unsupported upstream mirror protocol=%d epoch=%q", out.Protocol, out.Epoch)
	}
	return out, nil
}

func (c *UpstreamClient) GetSnapshot(ctx context.Context) (SnapshotManifest, error) {
	var snap SnapshotManifest
	raw, err := c.do(ctx, "/api/mirror/snapshot", nil, nil, 0)
	if err != nil {
		return snap, err
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		return snap, err
	}
	if snap.Protocol != 3 || snap.Format != "sql-gzip" || !uuidRE.MatchString(snap.ID) || !uuidRE.MatchString(snap.Epoch) || snap.Bytes <= 0 {
		return snap, errors.New("invalid upstream snapshot manifest")
	}
	return snap, nil
}

func (c *UpstreamClient) DownloadSnapshot(ctx context.Context, snapID string, expectedBytes int64, dst io.Writer) error {
	if !uuidRE.MatchString(snapID) {
		return errors.New("invalid snapshot ID")
	}
	_, err := c.do(ctx, "/api/mirror/snapshot/"+snapID+"/download", nil, dst, expectedBytes)
	return err
}

func (c *UpstreamClient) GetChanges(ctx context.Context, epoch, cursor string, offset int, highWater string) (ChangesPage, error) {
	var page ChangesPage
	params := url.Values{
		"epoch":  {epoch},
		"cursor": {cursor},
		"offset": {strconv.Itoa(offset)},
	}
	if highWater != "" {
		params.Set("highWater", highWater)
	}
	raw, err := c.do(ctx, "/api/mirror/changes?"+params.Encode(), nil, nil, 0)
	if err != nil {
		return page, err
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		return page, err
	}
	return page, nil
}

func (c *UpstreamClient) Ack(ctx context.Context, epoch, cursor string) error {
	_, err := c.do(ctx, "/api/mirror/ack", map[string]any{
		"epoch":  epoch,
		"cursor": cursor,
	}, nil, 0)
	return err
}
