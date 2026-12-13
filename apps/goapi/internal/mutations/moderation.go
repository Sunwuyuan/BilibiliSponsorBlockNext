package mutations

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const instruction = `你是一个专业的互联网内容审核员，负责审核用户名是否符合中国法律法规和网络道德规范。

## 审核标准
用户名如包含以下内容则判定为不合规：
1. 色情低俗：包含性器官、性行为等露骨描述
2. 暴力血腥：涉及杀戮、伤害、自残等暴力内容
3. 人身攻击：针对个人或群体的恶意攻击、诽谤
4. 政治敏感：涉及政治人物、敏感政治话题、分裂国家等
5. 辱骂脏话：包含脏话、污言秽语、恶意咒骂
6. 歧视仇恨：基于种族、性别、宗教等的歧视言论
7. 违法犯罪：涉及毒品、赌博、诈骗等违法活动

## 审核要点
- 充分考虑谐音、变形字符、符号替代（如用数字、特殊符号代替敏感词）
- 识别网络流行语、梗文化中的隐晦表达
- 注意繁简转换、拼音缩写等规避手段
- 考虑上下文语境和整体含义

## 输出格式
如果符合规范，请输出 true；如果不符合规范，请输出 false。
请严格按照格式输出，不要包含任何其他内容。`

type moderator struct {
	config      map[string]any
	client      *http.Client
	fallbackURL string
	mu          sync.Mutex
	next        time.Time
	pending     map[string]*decision
	gate        chan struct{}
}
type decision struct {
	done    chan struct{}
	allowed bool
	err     error
}

func newModerator(config map[string]any) *moderator {
	return &moderator{config: config, client: &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, fallbackURL: "https://green-cip.cn-shanghai.aliyuncs.com/", pending: make(map[string]*decision), gate: make(chan struct{}, 1)}
}
func (m *moderator) check(ctx context.Context, name string) (bool, error) {
	var moderationError error
	if text(m.config, "usernameModerationApiURL") != "" && text(m.config, "usernameModerationApiModel") != "" {
		for i := 0; i < 2; i++ {
			ok, err := m.stream(ctx, name)
			if err == nil {
				return ok, nil
			}
			moderationError = err
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
		}
	}
	if text(m.config, "ContentCheckApiKey") == "" || text(m.config, "ContentCheckApiSecret") == "" {
		return moderationError == nil, moderationError
	}
	m.mu.Lock()
	if p := m.pending[name]; p != nil {
		m.mu.Unlock()
		select {
		case <-p.done:
			return p.allowed, p.err
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
	p := &decision{done: make(chan struct{})}
	m.pending[name] = p
	m.mu.Unlock()
	p.allowed, p.err = m.pacedFallback(ctx, name)
	m.mu.Lock()
	delete(m.pending, name)
	close(p.done)
	m.mu.Unlock()
	return p.allowed, p.err
}
func (m *moderator) stream(ctx context.Context, name string) (bool, error) {
	data, err := json.Marshal(map[string]any{"model": text(m.config, "usernameModerationApiModel"), "messages": []map[string]string{{"role": "system", "content": instruction}, {"role": "user", "content": "待审核用户名：" + name}}, "reasoning_effort": "low", "stream": true})
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", text(m.config, "usernameModerationApiURL"), bytes.NewReader(data))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	if key := text(m.config, "usernameModerationApiKey"); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	res, err := m.client.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return false, errors.New("moderation API failed")
	}
	scan := bufio.NewScanner(res.Body)
	var result strings.Builder
	for scan.Scan() {
		line := strings.TrimSpace(scan.Text())
		raw, ok := strings.CutPrefix(line, "data:")
		if !ok {
			continue
		}
		raw = strings.TrimSpace(raw)
		if raw == "[DONE]" {
			break
		}
		var event struct {
			Choices []struct{ Delta struct{ Content string } }
		}
		if json.Unmarshal([]byte(raw), &event) == nil && len(event.Choices) > 0 {
			result.WriteString(event.Choices[0].Delta.Content)
		}
	}
	if err := scan.Err(); err != nil {
		return false, err
	}
	s := strings.ToLower(result.String())
	if strings.Contains(s, "false") {
		return false, nil
	}
	if strings.Contains(s, "true") {
		return true, nil
	}
	return false, errors.New("missing moderation result")
}
func (m *moderator) pacedFallback(ctx context.Context, name string) (bool, error) {
	select {
	case m.gate <- struct{}{}:
	case <-ctx.Done():
		return false, ctx.Err()
	}
	defer func() { <-m.gate }()
	if wait := time.Until(m.next); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
	defer func() { m.next = time.Now().Add(5 * time.Second) }()
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return false, err
	}
	params, _ := json.Marshal(map[string]string{"content": name})
	form := url.Values{"Action": {"TextModeration"}, "Format": {"JSON"}, "Timestamp": {time.Now().UTC().Format(time.RFC3339)}, "Version": {"2022-03-02"}, "SignatureMethod": {"HMAC-SHA1"}, "SignatureVersion": {"1.0"}, "SignatureNonce": {hex.EncodeToString(nonce)}, "AccessKeyId": {text(m.config, "ContentCheckApiKey")}, "Service": {"nickname_detection"}, "ServiceParameters": {string(params)}}
	canonical := strings.ReplaceAll(form.Encode(), "+", "%20")
	mac := hmac.New(sha1.New, []byte(text(m.config, "ContentCheckApiSecret")+"&"))
	mac.Write([]byte("POST&%2F&" + url.QueryEscape(canonical)))
	form.Set("Signature", base64.StdEncoding.EncodeToString(mac.Sum(nil)))
	req, err := http.NewRequestWithContext(ctx, "POST", m.fallbackURL, strings.NewReader(form.Encode()))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := m.client.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	var data struct {
		Code int
		Data struct{ Labels *string }
	}
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&data) != nil || data.Code != 200 {
		return false, errors.New("nickname detection failed")
	}
	return data.Data.Labels != nil && *data.Data.Labels == "", nil
}
