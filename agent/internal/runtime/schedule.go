package runtime

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Schedule is a Cron job's five cron fields on UTC, as the control plane accepts them
// (src/shared/utils/cron-schedule.utils.ts): numbers, *, ranges, lists and steps. When both the day of month and the
// day of week are restricted, a day matching either one is due, as in cron.
type Schedule struct {
	minutes, hours, days, months, weekdays uint64
	// anyDay and anyWeekday say the field starts with *, which makes the two day fields both have to match.
	anyDay, anyWeekday bool
}

type scheduleField struct {
	name     string
	min, max int
}

var scheduleFields = [5]scheduleField{
	{"minute", 0, 59}, {"hour", 0, 23}, {"day of month", 1, 31}, {"month", 1, 12}, {"day of week", 0, 6},
}

// scheduleHorizon bounds the search for the next due time: a schedule that matches no day within it, such as
// 30 February, never falls due.
const scheduleHorizon = 5 * 366 * 24 * time.Hour

// ParseSchedule reads five cron fields.
func ParseSchedule(text string) (Schedule, error) {
	fields := strings.Fields(text)
	if len(fields) != len(scheduleFields) {
		return Schedule{}, fmt.Errorf("the schedule %q is not five cron fields", text)
	}
	var sets [5]uint64
	for i, field := range fields {
		set, err := parseScheduleField(field, scheduleFields[i])
		if err != nil {
			return Schedule{}, fmt.Errorf("the schedule %q: %w", text, err)
		}
		sets[i] = set
	}
	return Schedule{minutes: sets[0], hours: sets[1], days: sets[2], months: sets[3], weekdays: sets[4],
		anyDay: strings.HasPrefix(fields[2], "*"), anyWeekday: strings.HasPrefix(fields[4], "*")}, nil
}

// parseScheduleField reads a list of *, n or n-m, each with an optional /step; n/step runs from n to the field's end.
func parseScheduleField(text string, field scheduleField) (uint64, error) {
	var set uint64
	for part := range strings.SplitSeq(text, ",") {
		span, stepText, stepped := strings.Cut(part, "/")
		step := 1
		if stepped {
			n, err := strconv.Atoi(stepText)
			if err != nil || n < 1 {
				return 0, fmt.Errorf("the %s field's step %q is not a positive number", field.name, stepText)
			}
			step = n
		}
		low, high, err := scheduleSpan(span, stepped, field)
		if err != nil {
			return 0, err
		}
		for value := low; value <= high; value += step {
			set |= 1 << value
		}
	}
	return set, nil
}

func scheduleSpan(span string, stepped bool, field scheduleField) (int, int, error) {
	if span == "*" {
		return field.min, field.max, nil
	}
	lowText, highText, ranged := strings.Cut(span, "-")
	low, err := scheduleNumber(lowText, field)
	if err != nil {
		return 0, 0, err
	}
	high := low
	switch {
	case ranged:
		if high, err = scheduleNumber(highText, field); err != nil {
			return 0, 0, err
		}
	case stepped:
		high = field.max
	}
	if low > high {
		return 0, 0, fmt.Errorf("the %s field's range %q runs backwards", field.name, span)
	}
	return low, high, nil
}

func scheduleNumber(text string, field scheduleField) (int, error) {
	n, err := strconv.Atoi(text)
	if err != nil || n < field.min || n > field.max || strings.HasPrefix(text, "+") {
		return 0, fmt.Errorf("the %s field takes %d to %d, not %q", field.name, field.min, field.max, text)
	}
	return n, nil
}

func has(set uint64, value int) bool { return set&(1<<value) != 0 }

func (s Schedule) dayMatches(t time.Time) bool {
	day, weekday := has(s.days, t.Day()), has(s.weekdays, int(t.Weekday()))
	if s.anyDay || s.anyWeekday {
		return day && weekday
	}
	return day || weekday
}

// Next is the first due time after t, on UTC, or the zero time when the schedule never falls due.
func (s Schedule) Next(t time.Time) time.Time {
	t = t.UTC().Truncate(time.Minute).Add(time.Minute)
	end := t.Add(scheduleHorizon)
	for t.Before(end) {
		switch {
		case !has(s.months, int(t.Month())):
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, time.UTC)
		case !s.dayMatches(t):
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, time.UTC)
		case !has(s.hours, t.Hour()):
			t = t.Truncate(time.Hour).Add(time.Hour)
		case !has(s.minutes, t.Minute()):
			t = t.Add(time.Minute)
		default:
			return t
		}
	}
	return time.Time{}
}
