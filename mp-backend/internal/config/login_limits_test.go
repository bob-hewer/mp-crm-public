package config

import (
	"strings"
	"testing"

	"mpcrm/internal/iam"
)

func TestLoginFailureThresholdConfiguration(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	cfg, err := Load("settings")
	if err != nil || cfg.LoginLimits != (iam.LoginLimits{Name: 10, IPInitial: 100, IPAfterHour: 5, IPAfterDay: 5}) {
		t.Fatal(cfg.LoginLimits, err)
	}

	writeFile(t, "settings", credentials+"LOGIN_ACCOUNT_ATTEMPTS=4\nLOGIN_IP_AFTER_HOUR_ATTEMPTS=2\nLOGIN_IP_AFTER_DAY_ATTEMPTS=1\n")
	t.Setenv("LOGIN_IP_INITIAL_ATTEMPTS", "7")
	cfg, err = Load("settings")
	if err != nil || cfg.LoginLimits != (iam.LoginLimits{Name: 4, IPInitial: 7, IPAfterHour: 2, IPAfterDay: 1}) {
		t.Fatal(cfg.LoginLimits, err)
	}

	for _, key := range []string{"LOGIN_ACCOUNT_ATTEMPTS", "LOGIN_IP_INITIAL_ATTEMPTS", "LOGIN_IP_AFTER_HOUR_ATTEMPTS", "LOGIN_IP_AFTER_DAY_ATTEMPTS"} {
		t.Run(key, func(t *testing.T) {
			for _, invalid := range []string{"", "-1", "0", "2.5", "wrong", "2147483648"} {
				t.Setenv(key, invalid)
				if _, err := Load("settings"); err == nil || !strings.Contains(err.Error(), key) {
					t.Fatalf("%s=%q: got %v", key, invalid, err)
				}
			}
		})
	}
}
