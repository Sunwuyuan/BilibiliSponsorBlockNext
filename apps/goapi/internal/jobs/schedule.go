package jobs

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Cron fields accept lists, ranges and steps. Seconds are optional.
type schedule struct {
	field              [6]map[int]bool
	anyDay, anyWeekday bool
	interval           time.Duration
}

func parseSchedule(expr string) (schedule, error) {
	s := schedule{interval: time.Second}
	expr = strings.ToLower(strings.TrimSpace(expr))
	if replacement, ok := map[string]string{"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *", "@minutely": "* * * * *", "@secondly": "* * * * * *", "@weekdays": "0 0 * * 1-5", "@weekends": "0 0 * * 0,6"}[expr]; ok {
		expr = replacement
	}
	fields := strings.Fields(expr)
	if len(fields) == 5 {
		fields = append([]string{"0"}, fields...)
	}
	if len(fields) != 6 {
		return s, fmt.Errorf("expected five or six fields in %q", expr)
	}
	bounds := [][2]int{{0, 59}, {0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}
	for i, value := range fields {
		if i == 4 {
			for n, name := range strings.Fields("jan feb mar apr may jun jul aug sep oct nov dec") {
				value = strings.ReplaceAll(value, name, strconv.Itoa(n+1))
			}
		} else if i == 5 {
			for n, name := range strings.Fields("sun mon tue wed thu fri sat") {
				value = strings.ReplaceAll(value, name, strconv.Itoa(n))
			}
		}
		values := map[int]bool{}
		s.field[i] = values
		for _, item := range strings.Split(value, ",") {
			span, stepText, hasStep := strings.Cut(item, "/")
			step := 1
			var err error
			if hasStep {
				step, err = strconv.Atoi(stepText)
				if err != nil || step <= 0 || step > 60 {
					return s, fmt.Errorf("invalid step %q", item)
				}
			}
			low, high := bounds[i][0], bounds[i][1]
			if span != "*" {
				first, last, isRange := strings.Cut(span, "-")
				low, err = strconv.Atoi(first)
				if err != nil {
					return s, err
				}
				if isRange {
					high, err = strconv.Atoi(last)
					if err != nil {
						return s, err
					}
				} else if !hasStep {
					high = low
				}
			}
			if low < bounds[i][0] || high > bounds[i][1] || high < low {
				return s, fmt.Errorf("invalid range %q", item)
			}
			for n := low; n <= high; n += step {
				values[n] = true
			}
		}
	}
	if s.field[5][7] {
		s.field[5][0] = true
		delete(s.field[5], 7)
	}
	s.anyDay = len(s.field[3]) == 31
	s.anyWeekday = len(s.field[5]) == 7
	if len(s.field[0]) == 1 && s.field[0][0] {
		s.interval = time.Minute
	}
	return s, nil
}

func (s schedule) matches(t time.Time) bool {
	day, weekday := s.field[3][t.Day()], s.field[5][int(t.Weekday())]
	date := day && weekday
	if !s.anyDay && !s.anyWeekday {
		date = day || weekday
	}
	return date && s.field[0][t.Second()] && s.field[1][t.Minute()] && s.field[2][t.Hour()] && s.field[4][int(t.Month())]
}

func (s schedule) loop(ctx context.Context, immediate bool, run func()) {
	if immediate && ctx.Err() == nil {
		run()
	}
	for ctx.Err() == nil {
		next := time.Now().Truncate(s.interval).Add(s.interval)
		timer := time.NewTimer(time.Until(next))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			if ctx.Err() == nil && s.matches(next) {
				run()
			}
		}
	}
}
