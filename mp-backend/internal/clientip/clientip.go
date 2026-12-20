// Package clientip determines the network identity used for password login.
package clientip

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"
)

// Resolver trusts a single immediate reverse proxy. An empty setting uses
// the TCP peer. Only its configured name is looked up, never request data.
type Resolver struct {
	proxy   string
	address netip.Addr
	lookup  func(context.Context, string, string) ([]netip.Addr, error)
}

func New(trustedProxy string) *Resolver {
	ip, _ := netip.ParseAddr(trustedProxy)
	return &Resolver{proxy: trustedProxy, address: ip.Unmap(), lookup: net.DefaultResolver.LookupNetIP}
}

// Source retains only the inputs needed to check login attribution while
// restarting services. Never keep the full request or its credentials.
type Source struct {
	remote    string
	forwarded []string
}

func RequestSource(q *http.Request) Source {
	return Source{remote: q.RemoteAddr, forwarded: q.Header.Values("X-Forwarded-For")}
}

// Addr returns an unzoned, canonical address for both IPv4 and IPv6. A trusted
// edge must overwrite X-Forwarded-For with a single verified address. Missing
// attribution must never put the whole proxy under a shared client ban.
func (r *Resolver) Addr(q *http.Request) (netip.Addr, error) {
	ip, _, err := r.Resolve(q.Context(), RequestSource(q))
	return ip, err
}

// Resolve also reports whether the immediate peer matches the proxy. A
// proposed trust change must be demonstrated through the intended route.
func (r *Resolver) Resolve(ctx context.Context, source Source) (netip.Addr, bool, error) {
	remote, err := netip.ParseAddrPort(source.remote)
	if err != nil || remote.Addr().Zone() != "" {
		return netip.Addr{}, false, errors.New("invalid login peer address")
	}
	peer := remote.Addr().Unmap()
	if r == nil || r.proxy == "" {
		return peer, false, nil
	}
	trusted, err := r.trusts(ctx, peer)
	if err != nil {
		return netip.Addr{}, false, err
	}
	if !trusted {
		return peer, false, nil
	}
	values := source.forwarded
	if len(values) == 1 {
		if ip, err := netip.ParseAddr(values[0]); err == nil && ip.Zone() == "" {
			return ip.Unmap(), true, nil
		}
	}
	return netip.Addr{}, true, errors.New("invalid client address from trusted proxy")
}

func (r *Resolver) trusts(ctx context.Context, peer netip.Addr) (bool, error) {
	if r.address.IsValid() {
		return peer == r.address, nil
	}
	// Compose can replace a proxy container while keeping the daemon alive.
	// Re-resolve the service name at admission so an obsolete peer isn't trusted.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	addresses, err := r.lookup(ctx, "ip", r.proxy)
	if err != nil || len(addresses) == 0 {
		return false, errors.New("cannot resolve configured login proxy")
	}
	for _, ip := range addresses {
		if peer == ip.Unmap() {
			return true, nil
		}
	}
	return false, nil
}
