package main

import (
	"regexp"
	"strconv"
	"strings"
)

var portRangePattern = regexp.MustCompile(`^(\d{1,5})-(\d{1,5})$`)

// parsePorts mirrors lib/policy.ts parsePorts: permissive split, hard
// validation. Malformed parts and absurd ranges (span > 1000, out of
// 1..65535, reversed) contribute nothing and never widen the set.
func parsePorts(text string) map[int]bool {
	ports := map[int]bool{}
	for _, part := range strings.FieldsFunc(text, func(r rune) bool {
		return r == ',' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	}) {
		if part == "" {
			continue
		}
		if m := portRangePattern.FindStringSubmatch(part); m != nil {
			from, _ := strconv.Atoi(m[1])
			to, _ := strconv.Atoi(m[2])
			if from >= 1 && to <= 65535 && to >= from && to-from <= 1000 {
				for p := from; p <= to; p++ {
					ports[p] = true
				}
			}
			continue
		}
		if n, err := strconv.Atoi(part); err == nil && n >= 1 && n <= 65535 {
			// strconv.Atoi accepts "+5"/"-5" unlike JS Number() edge cases;
			// require plain decimal digits to match the TS intent.
			if isPlainDecimal(part) {
				ports[n] = true
			}
		}
	}
	return ports
}

func isPlainDecimal(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// parseLines mirrors lib/policy.ts parseLines: trim, drop blanks and #-comments.
func parseLines(text string) []string {
	var out []string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		out = append(out, line)
	}
	return out
}
