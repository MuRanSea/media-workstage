// Text routes are model capabilities on one provider, not provider protocols.
package llm

import (
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strings"

	"media-workstage/internal/model"
)

type Wire string

const (
	Chat      Wire = "chat_completions"
	Responses Wire = "responses"
	Messages  Wire = "messages"
	Gemini    Wire = "gemini"
)

var wires = []Wire{Responses, Chat, Messages, Gemini}

func LegacyWire(p model.Protocol) Wire {
	switch p {
	case model.ProtocolAnthropic:
		return Messages
	case model.ProtocolGemini:
		return Gemini
	}
	return Chat
}

type Route struct {
	Wire      Wire     `json:"wire"`
	Native    bool     `json:"native"`
	Stream    string   `json:"stream"`
	Profile   string   `json:"profile,omitempty"`
	Efforts   []string `json:"efforts,omitempty"`
	Min       *int     `json:"min,omitempty"`
	Max       *int     `json:"max,omitempty"`
	NoImages  bool     `json:"no_images,omitempty"`
	Preferred bool     `json:"preferred,omitempty"`
}
type Override struct {
	Stream    string `json:"stream,omitempty"`
	Profile   string `json:"profile,omitempty"`
	NoImages  bool   `json:"no_images,omitempty"`
	Preferred bool   `json:"preferred,omitempty"`
}
type Overrides map[Wire]Override
type Choice struct {
	Wire           Wire   `json:"protocol,omitempty"`
	Mode           string `json:"mode,omitempty"`
	Effort         string `json:"effort,omitempty"`
	Budget         *int   `json:"budget,omitempty"`
	LegacyThinking bool   `json:"legacy_thinking,omitempty"`
}
type Plan struct {
	Wire    Wire   `json:"protocol"`
	Mode    string `json:"mode"`
	Profile string `json:"-"`
	Effort  string `json:"effort,omitempty"`
	Budget  *int   `json:"budget,omitempty"`
}

func profile(r Route, name string) Route {
	r.Profile = name
	switch name {
	case "effort", "effort_extended":
		if r.Wire == Chat || r.Wire == Responses {
			r.Efforts = []string{"low", "medium", "high"}
			if name == "effort_extended" {
				r.Profile = "effort"
				r.Efforts = []string{"none", "low", "medium", "high", "xhigh"}
			}
			return r
		}
	case "adaptive":
		if r.Wire == Messages {
			r.Efforts = []string{"low", "medium", "high", "max"}
			return r
		}
	case "levels":
		if r.Wire == Gemini {
			r.Efforts = []string{"low", "high"}
			return r
		}
	case "budget":
		lo, hi := 0, 24576
		if r.Wire == Messages {
			lo, hi = 1024, anthropicMaxTokens-1
		} else if r.Wire != Gemini {
			break
		}
		r.Min, r.Max = &lo, &hi
		return r
	case "ark_switch":
		if r.Wire == Chat {
			r.Efforts = []string{"disabled", "enabled"}
			return r
		}
	}
	r.Profile = ""
	return r
}
func Routes(p model.Protocol, base, id string, catalog []Route, overrides Overrides) []Route {
	legacy := LegacyWire(p)
	u, _ := url.Parse(base)
	host := ""
	if u != nil && u.Scheme == "https" {
		host = u.Hostname()
	}
	known := map[Wire]Route{}
	if len(catalog) > 0 {
		for _, r := range catalog {
			known[r.Wire] = r
		}
	} else {
		known[legacy] = Route{Wire: legacy, Native: true, Stream: "unknown"}
	}
	if len(catalog) == 0 {
		r := known[legacy]
		switch {
		case p == model.ProtocolOpenAICompatible && host == "api.openai.com":
			// These exact model families document both endpoints; do not infer capabilities for arbitrary relays.
			switch id {
			case "gpt-5.1", "gpt-5.2", "gpt-5.4", "gpt-5.4-2026-03-05", "gpt-5.5", "gpt-5.5-2026-04-23":
				r.Stream = "yes"
				r.Profile = "effort"
				r.Efforts = []string{"none", "low", "medium", "high"}
				if id != "gpt-5.1" {
					r.Efforts = append(r.Efforts, "xhigh")
				}
				v := r
				v.Wire = Responses
				known[Responses] = v
			case "o3", "o4-mini", "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini":
				r.Stream = "yes"
				v := r
				v.Wire = Responses
				if id == "o3" || id == "o4-mini" || strings.HasPrefix(id, "gpt-5") {
					r = profile(r, "effort")
					v = profile(v, "effort")
					if strings.HasPrefix(id, "gpt-5") {
						r.Efforts = append([]string{"minimal"}, r.Efforts...)
						v.Efforts = slices.Clone(r.Efforts)
					}
				}
				known[Responses] = v
			}
		case p == model.ProtocolAnthropic && host == "api.anthropic.com":
			switch id {
			case "claude-opus-4-6":
				r.Stream = "yes"
				r = profile(r, "adaptive")
			case "claude-sonnet-4-5", "claude-sonnet-4-5-20250929":
				r.Stream = "yes"
				r = profile(r, "budget")
			}
		case p == model.ProtocolGemini && host == "generativelanguage.googleapis.com":
			switch strings.TrimPrefix(id, "models/") {
			case "gemini-2.5-flash":
				r.Stream = "yes"
				r = profile(r, "budget")
			case "gemini-3-pro-preview", "gemini-3.1-pro-preview":
				r.Stream = "yes"
				r = profile(r, "levels")
			}
		case p == model.ProtocolLink42:
			// The protocol documents SSE. No effort profiles: those stay on the official hosts.
			r.Stream = "yes"
		case p == model.ProtocolArk && host == "ark.cn-beijing.volces.com":
			switch id {
			case "doubao-seed-2-1-pro-260915", "doubao-seed-2-1-lite-260915", "doubao-seed-2-1-turbo-260628", "doubao-seed-2-0-mini-260428":
				// Ark's deep-thinking guide lists these exact IDs for Chat and Responses.
				// Offer the distinct levels, not aliases that the provider maps to the same level.
				r.Stream = "yes"
				r.Profile = "effort"
				r.Efforts = []string{"minimal", "low", "medium", "high"}
				v := r
				v.Wire = Responses
				known[Responses] = v
			case "doubao-seed-1-6-250615", "doubao-seed-1-6-thinking-250615":
				r.Stream = "yes"
				if id == "doubao-seed-1-6-250615" {
					r = profile(r, "ark_switch")
				}
			}
		}
		known[legacy] = r
	}
	for _, w := range wires {
		v, ok := overrides[w]
		if !ok {
			continue
		}
		r, ok := known[w]
		if !ok {
			if len(catalog) > 0 {
				continue
			}
			r = Route{Wire: w, Stream: "unknown"}
		}
		if v.Stream == "yes" || v.Stream == "no" {
			r.Stream = v.Stream
		}
		if v.Profile != "" {
			r = profile(Route{Wire: w, Stream: r.Stream, Native: r.Native}, v.Profile)
		}
		r.NoImages = v.NoImages
		r.Preferred = v.Preferred
		known[w] = r
	}
	var out []Route
	for _, w := range wires {
		if r, ok := known[w]; ok {
			out = append(out, r)
		}
	}
	rank := func(r Route) int {
		n := 0
		if !r.Preferred {
			n += 8
		}
		if !r.Native {
			n += 2
		}
		if r.Stream != "yes" {
			n += 4
		}
		if r.Wire != legacy {
			n++
		}
		return n
	}
	sort.SliceStable(out, func(i, j int) bool { return rank(out[i]) < rank(out[j]) })
	return out
}
func Resolve(p model.Protocol, routes []Route, c Choice, images bool) (Plan, error) {
	legacy := c.Wire == "" && c.Mode == ""
	w := c.Wire
	if w == "legacy" || legacy {
		w = LegacyWire(p)
	}
	mode := c.Mode
	if mode == "" {
		if legacy {
			mode = "buffered"
		} else {
			mode = "auto"
		}
	}
	if mode != "auto" && mode != "buffered" && mode != "stream" {
		return Plan{}, fmt.Errorf("无效的返回方式 %s", mode)
	}
	for _, r := range routes {
		if (w != "" && w != "auto" && w != r.Wire) || (images && r.NoImages) || (mode == "stream" && r.Stream == "no") {
			continue
		}
		v := Plan{Wire: r.Wire, Mode: mode, Profile: r.Profile, Effort: c.Effort, Budget: c.Budget}
		if mode == "auto" {
			v.Mode = "buffered"
			if r.Stream == "yes" {
				v.Mode = "stream"
			}
		}
		if (legacy || c.LegacyThinking) && p == model.ProtocolArk && v.Wire == Chat && v.Effort == "" && v.Budget == nil {
			v.Profile = "ark_switch"
			v.Effort = "disabled"
			return v, nil
		}
		if c.Effort != "" && !slices.Contains(r.Efforts, c.Effort) || c.Budget != nil && (r.Min == nil || *c.Budget < *r.Min || *c.Budget > *r.Max || c.Effort != "") {
			return Plan{}, fmt.Errorf("当前模型和协议不支持该思考设置，请重新选择")
		}
		return v, nil
	}
	return Plan{}, fmt.Errorf("所选协议不可用，或不支持该返回方式/参考图，请重新选择")
}
