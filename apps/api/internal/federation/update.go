package federation

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"time"
)

type updateStatus struct {
	Current   string     `json:"current"`
	Latest    string     `json:"latest"`
	Checking  bool       `json:"checking"`
	Failed    bool       `json:"failed"`
	CheckedAt *time.Time `json:"checkedAt"`
}

const releaseBranch = "main"

var revision = regexp.MustCompile(`^[a-f0-9]{40}$`)

func latestBuild(r io.Reader) string {
	var result struct {
		Runs []struct {
			SHA        string `json:"head_sha"`
			Branch     string `json:"head_branch"`
			Conclusion string `json:"conclusion"`
		} `json:"workflow_runs"`
	}
	if json.NewDecoder(io.LimitReader(r, 1<<20)).Decode(&result) == nil && len(result.Runs) > 0 {
		run := result.Runs[0]
		if run.Branch == releaseBranch && run.Conclusion == "success" && revision.MatchString(run.SHA) {
			return run.SHA
		}
	}
	return ""
}

// Caller holds mu. Only consult the project's image workflow, never a peer.
func (s *service) startUpdateCheck() {
	if s.ctx.Err() != nil || s.update.Checking || s.update.CheckedAt != nil && time.Since(*s.update.CheckedAt) < time.Minute {
		return
	}
	s.update.Checking = true
	s.update.Current = os.Getenv("BSB_GIT_COMMIT")
	s.workers.Go(func() {
		const endpoint = "https://api.github.com/repos/Sunwuyuan/BilibiliSponsorBlockNext/actions/workflows/image.yml/runs?branch=" + releaseBranch + "&status=success&per_page=1"
		client := http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		req, _ := http.NewRequestWithContext(s.ctx, http.MethodGet, endpoint, nil)
		latest := ""
		if res, err := client.Do(req); err == nil {
			defer res.Body.Close()
			if res.StatusCode == http.StatusOK {
				latest = latestBuild(res.Body)
			}
		}
		s.locked(func() {
			now := time.Now().UTC()
			s.update.CheckedAt = &now
			s.update.Checking = false
			s.update.Failed = latest == ""
			if latest != "" {
				s.update.Latest = latest
			}
		})
	})
}
