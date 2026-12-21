package records

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

var phoneNumber = regexp.MustCompile(`^\+[1-9][0-9]{1,14}$`)

type phonePlan struct {
	lengths   []int
	prefix    *regexp.Regexp
	transform string
	regions   map[int][]phoneRegion
}

// Only shared calling codes whose regions disagree at this length need
// disambiguation. Match the first applicable region in metadata order.
type phoneRegion struct {
	digits   *regexp.Regexp
	national *regexp.Regexp
	possible bool
}

func (p phonePlan) acceptsLength(number string) bool {
	for _, region := range p.regions[len(number)] {
		if region.digits.MatchString(number) && (region.national == nil || region.national.MatchString(number)) {
			return region.possible
		}
	}
	return slices.Contains(p.lengths, len(number))
}

func (p phonePlan) possible(number string) bool {
	// With the pinned plans a possible length survives prefix parsing.
	// An otherwise impossible length may become possible after removing
	// a domestic prefix or applying a local dialing rule. This is only
	// for validation. Keep the submitted international digits unchanged.
	if p.acceptsLength(number) {
		return true
	}
	if p.prefix == nil {
		return false
	}
	match := p.prefix.FindStringSubmatchIndex(number)
	if match == nil {
		return false
	}
	local := number[match[1]:]
	if p.transform != "" && len(match) > 2 && match[len(match)-2] >= 0 {
		local = string(p.prefix.ExpandString(nil, p.transform, number, match)) + local
	}
	return p.acceptsLength(local)
}

func possiblePhone(s string) bool {
	if !phoneNumber.MatchString(s) {
		return false
	}
	// International calling codes are one to three digits and prefix-free.
	for end := 2; end <= 4 && end < len(s); end++ {
		if plan, ok := phonePlans[s[1:end]]; ok {
			return plan.possible(s[end:])
		}
	}
	return false
}

// Phone values are stored as international digits. Strip display punctuation
// only from a phone-like query, never from ordinary text or generated numbers.
func phoneSearchDigits(search string) string {
	var digits strings.Builder
	for _, r := range search {
		switch {
		case r >= '0' && r <= '9', r == '+' && digits.Len() == 0:
			digits.WriteRune(r)
		case unicode.IsSpace(r), unicode.Is(unicode.Pd, r), strings.ContainsRune("().", r):
		default:
			return ""
		}
	}
	value := digits.String()
	if value == "" || value == "+" {
		return ""
	}
	return value
}

// PhoneTerm uses the workspace's interpretation of national input, when
// supplied. Without a region, formatted substrings still match stored digits.
func (q Search) PhoneTerm() string {
	if q.Phone != "" {
		return q.Phone
	}
	value := phoneSearchDigits(q.Search)
	if value == "" {
		return q.Search
	}
	if strings.HasPrefix(value, "00") && possiblePhone("+"+value[2:]) {
		return "+" + value[2:]
	}
	return value
}
