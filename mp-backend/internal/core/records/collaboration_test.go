package records

import (
	"strings"
	"testing"
)

func TestCommentFormat(t *testing.T) {
	in := CommentInput{ID: NewID(), Text: "Я🙂e\u0301", Format: []CommentSpan{
		{From: 0, To: 1, Bold: true, Italic: true, Strike: true, Href: "https://example.test/путь"},
		{From: 1, To: 2, Code: true},
		{From: 2, To: 4, Href: "http://example.test:8080/a?b=1#c"},
	}}
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, spans := range map[string][]CommentSpan{
		"negative":  {{From: -1, To: 1, Bold: true}},
		"empty":     {{From: 1, To: 1, Bold: true}},
		"backwards": {{From: 2, To: 1, Bold: true}},
		"past end":  {{From: 1, To: 5, Bold: true}},
		"overlap":   {{From: 0, To: 2, Italic: true}, {From: 1, To: 3, Strike: true}},
		"unordered": {{From: 2, To: 3, Italic: true}, {From: 0, To: 1, Strike: true}},
		"no mark":   {{From: 0, To: 1}},
		"code bold": {{From: 0, To: 1, Code: true, Bold: true}},
		"code link": {{From: 0, To: 1, Code: true, Href: "https://example.test"}},
	} {
		in.Format = spans
		if in.Validate() != ErrInvalid {
			t.Errorf("accepted %s", name)
		}
	}
	for _, href := range []string{
		"relative", "/abc", "//example.test/path", "http:abc", "https:///empty", "https://:443",
		"ftp://example.test", "javascript:alert(1)", "https://a:b@example.test", "https://@example.test",
		"https://example.test/a b", "https://example.test/?x=\u00a0", "https://example.test/\u007f",
		"https://example.test/\n", "https://example.test/\\x", "https://example.test/\xff",
	} {
		in.Format = []CommentSpan{{To: 1, Href: href}}
		if in.Validate() != ErrInvalid {
			t.Errorf("accepted href %q", href)
		}
	}
}

func TestCommentFormatLimits(t *testing.T) {
	in := CommentInput{ID: NewID(), Text: strings.Repeat("x", MaxCommentSpans+1)}
	for i := range MaxCommentSpans {
		in.Format = append(in.Format, CommentSpan{From: i, To: i + 1, Bold: true})
	}
	prefix := "https://example.test/"
	link := prefix + strings.Repeat("x", MaxCommentHrefBytes-len(prefix)-2) + "я"
	for i := range MaxCommentLinksBytes / MaxCommentHrefBytes {
		in.Format[i].Href = link
	}
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	in.Format = append(in.Format, CommentSpan{From: MaxCommentSpans, To: MaxCommentSpans + 1, Code: true})
	if in.Validate() != ErrInvalid {
		t.Fatal("accepted too many spans")
	}
	in.Format = in.Format[:MaxCommentSpans]
	in.Format[MaxCommentSpans-1].Href = prefix
	if in.Validate() != ErrInvalid {
		t.Fatal("accepted too many link bytes")
	}
	in.Format = in.Format[:1]
	in.Format[0].Href += "x"
	if in.Validate() != ErrInvalid {
		t.Fatal("accepted oversized link")
	}
}
