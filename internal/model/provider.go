package model

// Protocol is the API dialect a Provider speaks. It decides which adapter serves the
// Provider and which card kinds it can run; several Providers may share one Protocol.
type Protocol string

const (
	ProtocolArk              Protocol = "ark" // Volcengine Ark native
	ProtocolMiniMax          Protocol = "minimax"
	ProtocolKling            Protocol = "kling"
	ProtocolMidjourney       Protocol = "midjourney" // midjourney-proxy /mj protocol
	ProtocolGemini           Protocol = "gemini"
	ProtocolOpenAICompatible Protocol = "openai_compatible"
	ProtocolAnthropic        Protocol = "anthropic" // Anthropic Messages API
	ProtocolAPIMart          Protocol = "apimart"
	// ProtocolHeighliner is the Heighliner gateway's media platform protocol (/media/v1)
	// plus its Chat Completions entry, configured with the gateway's root address.
	ProtocolHeighliner Protocol = "heighliner"
	// ProtocolLink42 is LINK42's own protocol: Chat Completions, async Images, and Videos,
	// configured with the site root. See ADR 0013.
	ProtocolLink42 Protocol = "link42"
)
