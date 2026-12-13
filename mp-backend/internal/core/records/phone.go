package records

import (
	"regexp"
	"slices"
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
