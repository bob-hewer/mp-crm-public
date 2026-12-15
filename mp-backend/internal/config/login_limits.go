package config

import (
	"fmt"
	"strconv"

	"mpcrm/internal/iam"
)

func loadLoginLimits(value func(string, string) string) (iam.LoginLimits, error) {
	limits := iam.DefaultLoginLimits()
	for _, s := range []struct {
		env    string
		target *int
	}{
		{"LOGIN_ACCOUNT_ATTEMPTS", &limits.Name},
		{"LOGIN_IP_INITIAL_ATTEMPTS", &limits.IPInitial},
		{"LOGIN_IP_AFTER_HOUR_ATTEMPTS", &limits.IPAfterHour},
		{"LOGIN_IP_AFTER_DAY_ATTEMPTS", &limits.IPAfterDay},
	} {
		raw := value(s.env, strconv.Itoa(*s.target))
		n, err := strconv.ParseUint(raw, 10, 31)
		if err != nil || n == 0 {
			return iam.LoginLimits{}, fmt.Errorf("%s must be an integer from 1 to 2147483647", s.env)
		}
		*s.target = int(n)
	}
	return limits, nil
}
