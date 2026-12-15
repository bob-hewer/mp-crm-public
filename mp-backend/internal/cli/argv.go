package cli

import (
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// forwardArgs keeps original spellings, repeats and positional data. pflag
// determines option arity, including grouped shorthand flags and custom values.
// ParseAll reports flags without calling their setters a second time.
func forwardArgs(argv []string, cmd *cobra.Command) ([]string, error) {
	transport := cmd.Root().PersistentFlags()
	flags := pflag.NewFlagSet("", pflag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.SetNormalizeFunc(cmd.Flags().GetNormalizeFunc())
	flags.AddFlagSet(cmd.Flags())
	kept := make([]string, 0, len(argv))
	limit := len(argv)
	// SetInterspersed(false) can leave an entire positional tail, including
	// flag-looking strings, without an explicit -- boundary.
	positional := cmd.Flags().Args()
	if len(positional) <= limit && slices.Equal(argv[limit-len(positional):], positional) {
		limit -= len(positional)
	}
	for i := 0; i < len(argv); {
		token := argv[i]
		if i >= limit || token == "--" {
			kept = append(kept, argv[i:]...)
			break
		}
		if !strings.HasPrefix(token, "-") || token == "-" {
			kept = append(kept, token)
			i++
			continue
		}
		local := false
		// An empty lookahead always parses as data. If pflag consumes it, the
		// next real token belongs to this option even when it starts with '-'.
		err := flags.ParseAll([]string{token, ""}, func(f *pflag.Flag, _ string) error {
			local = transport.Lookup(f.Name) == f
			return nil
		})
		if err != nil {
			return nil, UsageError(err)
		}
		end := i + 1
		if flags.NArg() == 0 {
			if end == len(argv) {
				return nil, UsageError(fmt.Errorf("missing value for %s", token))
			}
			end++
		}
		if !local {
			kept = append(kept, argv[i:end]...)
		}
		i = end
	}
	return kept, nil
}
