package hostpolicy

import (
	"cmp"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strings"
)

// Blocking turns visitors away by address or country before any rule opens a port to them.
type Blocking struct {
	// Addresses are blocked addresses and CIDR ranges.
	Addresses []string `json:"addresses"`
	// Countries are ISO 3166-1 alpha-2 codes. CountryRangesHash names their address ranges, which the Agent
	// fetches from Fastploy separately, so the desired state stays small.
	Countries         []string `json:"countries"`
	CountryRangesHash string   `json:"countryRangesHash"`
	// CountryRanges holds each country's ranges ("a-b", an address or a CIDR). The Agent fills it in.
	CountryRanges map[string][]string `json:"countryRanges,omitempty"`
	// Exempt addresses are never blocked: the Compute's Servers, Fastploy, and Cloudflare's edge, whose
	// visitors the proxy checks by the country and address Cloudflare reports.
	Exempt []string `json:"exempt"`
}

const (
	maxBlockedAddresses = 1000
	maxExemptAddresses  = 1000
	// maxCountryRanges keeps nft's memory while loading near 300 MB; the largest country has about 92,000.
	maxCountryRanges = 200_000
	// addressCounter counts drops of blocked addresses; each country has its own "drops_<code>".
	addressCounter = "drops_addresses"
)

var countryCode = regexp.MustCompile(`^[A-Z]{2}$`)

func (b *Blocking) validate() error {
	if b == nil {
		return nil
	}
	if len(b.Addresses) > maxBlockedAddresses || len(b.Exempt) > maxExemptAddresses {
		return errors.New("too many blocked or exempt addresses")
	}
	for _, address := range append(append([]string{}, b.Addresses...), b.Exempt...) {
		if _, err := parseRange(address); err != nil {
			return fmt.Errorf("invalid address %q", address)
		}
	}
	total := 0
	for _, country := range b.Countries {
		if !countryCode.MatchString(country) {
			return fmt.Errorf("invalid country %q", country)
		}
		ranges, ok := b.CountryRanges[country]
		if !ok {
			return fmt.Errorf("address ranges of %s are missing", country)
		}
		total += len(ranges)
		for _, value := range ranges {
			if _, err := parseRange(value); err != nil {
				return fmt.Errorf("invalid range %q of %s", value, country)
			}
		}
	}
	if total > maxCountryRanges {
		return fmt.Errorf("%d country ranges is more than %d", total, maxCountryRanges)
	}
	return nil
}

func (b *Blocking) active() bool {
	return b != nil && (len(b.Addresses) > 0 || len(b.Countries) > 0)
}

// span is an inclusive address range; counter names the country it belongs to, if any.
type span struct {
	start, end netip.Addr
	counter    string
}

// parseRange reads "a-b", an address, or a CIDR range.
func parseRange(value string) (span, error) {
	if strings.Contains(value, "%") {
		return span{}, errors.New("an address with a zone cannot be blocked")
	}
	if first, last, found := strings.Cut(value, "-"); found {
		start, err := netip.ParseAddr(first)
		if err != nil {
			return span{}, err
		}
		end, err := netip.ParseAddr(last)
		if err != nil || start.Is4() != end.Is4() || end.Less(start) {
			return span{}, errors.New("invalid range")
		}
		return span{start: start, end: end}, nil
	}
	prefix, err := parseSource(value)
	if err != nil {
		return span{}, errors.New("invalid address")
	}
	return span{start: prefix.Addr(), end: lastAddress(prefix)}, nil
}

func lastAddress(prefix netip.Prefix) netip.Addr {
	bytes := prefix.Addr().AsSlice()
	for bit := prefix.Bits(); bit < len(bytes)*8; bit++ {
		bytes[bit/8] |= 0x80 >> (bit % 8)
	}
	last, _ := netip.AddrFromSlice(bytes)
	return last
}

// mergeSpans sorts spans and joins overlapping and adjacent ones, since nft refuses overlapping intervals.
// Where two counters' spans overlap, the earlier one keeps the shared addresses.
func mergeSpans(spans []span) []span {
	slices.SortFunc(spans, func(a, b span) int {
		return cmp.Or(a.start.Compare(b.start), a.end.Compare(b.end))
	})
	merged := []span{}
	for _, next := range spans {
		if len(merged) == 0 {
			merged = append(merged, next)
			continue
		}
		last := &merged[len(merged)-1]
		sameFamily := last.start.Is4() == next.start.Is4()
		touches := sameFamily && (!last.end.Next().IsValid() || !last.end.Next().Less(next.start))
		switch {
		case touches && last.counter == next.counter:
			if last.end.Less(next.end) {
				last.end = next.end
			}
		case sameFamily && !last.end.Less(next.start):
			// Overlaps another counter's span: keep only what lies past it.
			if last.end.Less(next.end) {
				merged = append(merged, span{start: last.end.Next(), end: next.end, counter: next.counter})
			}
		default:
			merged = append(merged, next)
		}
	}
	return merged
}

func renderSpan(s span) string {
	element := s.start.String()
	if s.end != s.start {
		element += "-" + s.end.String()
	}
	if s.counter != "" {
		element += ` : "` + s.counter + `"`
	}
	return element
}

func byFamily(spans []span) (ipv4, ipv6 []string) {
	for _, s := range mergeSpans(spans) {
		if s.start.Is4() {
			ipv4 = append(ipv4, renderSpan(s))
		} else {
			ipv6 = append(ipv6, renderSpan(s))
		}
	}
	return ipv4, ipv6
}

func spansOf(values []string, counter string) []span {
	spans := make([]span, 0, len(values))
	for _, value := range values {
		if parsed, err := parseRange(value); err == nil {
			parsed.counter = counter
			spans = append(spans, parsed)
		}
	}
	return spans
}

func countryCounter(country string) string { return "drops_" + strings.ToLower(country) }

var blockingSets = []struct{ name, declaration string }{
	{"exempt4", "set exempt4 { type ipv4_addr; flags interval; }"},
	{"exempt6", "set exempt6 { type ipv6_addr; flags interval; }"},
	{"blocked4", "set blocked4 { type ipv4_addr; flags interval; }"},
	{"blocked6", "set blocked6 { type ipv6_addr; flags interval; }"},
	{"countries4", "map countries4 { type ipv4_addr : counter; flags interval; }"},
	{"countries6", "map countries6 { type ipv6_addr : counter; flags interval; }"},
}

// renderBlockingSets declares the sets in table (such as "inet fastploy") and refills them. `flush table` empties
// chains but keeps set elements, so each set is flushed on its own; Fastploy always sends blocking, so turning it off
// empties the sets. Named counters survive a reload, so drops counted since the last report are not lost.
func renderBlockingSets(table string, blocking *Blocking) string {
	var out strings.Builder
	countries := slices.Clone(blocking.Countries)
	slices.Sort(countries)
	out.WriteString("table " + table + " {\n")
	out.WriteString("\tcounter " + addressCounter + " {}\n")
	for _, country := range countries {
		out.WriteString("\tcounter " + countryCounter(country) + " {}\n")
	}
	for _, set := range blockingSets {
		out.WriteString("\t" + set.declaration + "\n")
	}
	out.WriteString("}\n")
	for _, set := range blockingSets {
		kind := "set"
		if strings.HasPrefix(set.name, "countries") {
			kind = "map"
		}
		out.WriteString(fmt.Sprintf("flush %s %s %s\n", kind, table, set.name))
	}
	countrySpans := []span{}
	for _, country := range countries {
		countrySpans = append(countrySpans, spansOf(blocking.CountryRanges[country], countryCounter(country))...)
	}
	exempt4, exempt6 := byFamily(spansOf(blocking.Exempt, ""))
	blocked4, blocked6 := byFamily(spansOf(blocking.Addresses, ""))
	countries4, countries6 := byFamily(countrySpans)
	for _, set := range []struct {
		name     string
		elements []string
	}{
		{"exempt4", exempt4}, {"exempt6", exempt6},
		{"blocked4", blocked4}, {"blocked6", blocked6},
		{"countries4", countries4}, {"countries6", countries6},
	} {
		if len(set.elements) > 0 {
			out.WriteString(fmt.Sprintf("add element %s %s { %s }\n", table, set.name, strings.Join(set.elements, ", ")))
		}
	}
	return out.String()
}

// blockingChain drops blocked visitors on every port but TCP 80, which only redirects to HTTPS and answers
// certificate challenges, so renewals keep working while a country is blocked.
const blockingChain = `	chain blocks {
		tcp dport 80 return
		ip saddr @exempt4 return
		ip6 saddr @exempt6 return
		ip saddr @blocked4 counter name "` + addressCounter + `" drop
		ip6 saddr @blocked6 counter name "` + addressCounter + `" drop
		counter name ip saddr map @countries4 drop
		counter name ip6 saddr map @countries6 drop
	}
`
