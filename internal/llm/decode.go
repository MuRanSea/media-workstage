package llm

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

type frame struct {
	text                    string
	activity, thinking, end bool
}
type decodeState struct {
	begun      bool
	stopReason string
}
type block struct {
	Type     string  `json:"type"`
	Text     string  `json:"text"`
	Thinking string  `json:"thinking"`
	Content  []block `json:"content"`
}

func (s *decodeState) begin(f *frame) {
	if !s.begun {
		s.begun = true
		f.activity = true
	}
}
func finish(reason string, normal ...string) error {
	for _, n := range normal {
		if reason == n {
			return nil
		}
	}
	switch reason {
	case "length", "max_tokens", "MAX_TOKENS", "incomplete":
		return fail("output_truncated", "回答未完成：达到输出上限或模型提前结束")
	case "refusal", "content_filter", "SAFETY":
		return fail("output_filtered", "回答被拒绝或过滤")
	}
	return fail("incomplete_output", "未正常完成："+reason)
}
func (s *decodeState) decode(w Wire, b []byte, stream bool) (f frame, err error) {
	var env struct {
		Type  string          `json:"type"`
		Error json.RawMessage `json:"error"`
		Base  struct {
			Code int    `json:"status_code"`
			Msg  string `json:"status_msg"`
		} `json:"base_resp"`
	}
	if err = json.Unmarshal(b, &env); err != nil {
		return f, errors.New("无法解析服务商响应")
	}
	if env.Type == "error" || (len(env.Error) > 0 && !bytes.Equal(env.Error, []byte("null"))) {
		return f, fmt.Errorf("服务商错误：%s", errorText(b))
	}
	if env.Base.Code != 0 {
		return f, fmt.Errorf("服务商错误 %d：%s", env.Base.Code, env.Base.Msg)
	}
	switch w {
	case Chat:
		var v struct {
			Choices []struct {
				Index int
				Delta struct {
					Role, Content string
					Reason        string `json:"reasoning_content"`
					Reasoning     string
				}
				Message struct{ Content string }
				Finish  string `json:"finish_reason"`
			}
		}
		if err = json.Unmarshal(b, &v); err != nil {
			return
		}
		for _, c := range v.Choices {
			if c.Index != 0 {
				continue
			}
			if stream {
				f.text = c.Delta.Content
				f.thinking = c.Delta.Reason != "" || c.Delta.Reasoning != ""
				f.activity = f.thinking
				if c.Delta.Role != "" {
					s.begin(&f)
				}
			} else {
				f.text = c.Message.Content
			}
			f.end = !stream || c.Finish != ""
			if c.Finish != "" {
				err = finish(c.Finish, "stop")
			}
			return
		}
		if !stream {
			err = errors.New("模型没有返回结果")
		}
	case Responses:
		if stream {
			switch env.Type {
			case "response.created", "response.in_progress":
				s.begin(&f)
			case "response.output_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
				var v struct{ Delta string }
				if err = json.Unmarshal(b, &v); err != nil {
					return
				}
				if env.Type == "response.output_text.delta" {
					f.text = v.Delta
				} else {
					f.thinking = v.Delta != ""
					f.activity = f.thinking
				}
			case "response.completed":
				f.end = true
			case "response.incomplete":
				err = finish("incomplete")
			case "response.failed":
				err = errors.New("服务商报告生成失败")
			case "response.refusal.delta":
				err = finish("refusal")
			}
			return
		}
		var v struct {
			Status string
			Output []block
		}
		if err = json.Unmarshal(b, &v); err != nil {
			return
		}
		for _, item := range v.Output {
			if item.Type == "message" {
				for _, part := range item.Content {
					if part.Type == "output_text" {
						f.text += part.Text
					} else if part.Type == "refusal" {
						return f, finish("refusal")
					}
				}
			}
		}
		f.end = true
		err = finish(v.Status, "completed")
	case Messages:
		var v struct {
			Delta struct {
				Type, Text, Thinking string
				Stop                 string `json:"stop_reason"`
			}
			Block   block `json:"content_block"`
			Content []block
			Stop    string `json:"stop_reason"`
		}
		if err = json.Unmarshal(b, &v); err != nil {
			return
		}
		if stream {
			switch env.Type {
			case "message_start":
				s.begin(&f)
			case "content_block_start":
				if v.Block.Type == "text" {
					f.text = v.Block.Text
				} else if v.Block.Type == "thinking" {
					f.thinking = true
					s.begin(&f)
				}
			case "content_block_delta":
				if v.Delta.Type == "text_delta" {
					f.text = v.Delta.Text
				} else if v.Delta.Type == "thinking_delta" {
					f.thinking = v.Delta.Thinking != ""
					f.activity = f.thinking
				}
			case "message_delta":
				s.stopReason = v.Delta.Stop
			case "message_stop":
				f.end = true
				err = finish(s.stopReason, "end_turn", "stop_sequence")
			}
			return
		}
		for _, p := range v.Content {
			if p.Type == "text" {
				f.text += p.Text
			}
		}
		f.end = true
		err = finish(v.Stop, "end_turn", "stop_sequence")
	case Gemini:
		var v struct {
			Candidates []struct {
				Index   int
				Content struct {
					Parts []struct {
						Text    string
						Thought bool
					}
				}
				Finish string `json:"finishReason"`
			}
			Feedback struct {
				Reason string `json:"blockReason"`
			} `json:"promptFeedback"`
		}
		if err = json.Unmarshal(b, &v); err != nil {
			return
		}
		if v.Feedback.Reason != "" {
			return f, fail("output_filtered", "请求被拦截："+v.Feedback.Reason)
		}
		for _, c := range v.Candidates {
			if c.Index != 0 {
				continue
			}
			var text strings.Builder
			for _, p := range c.Content.Parts {
				if p.Thought {
					f.thinking = f.thinking || p.Text != ""
				} else {
					text.WriteString(p.Text)
				}
			}
			f.text = text.String()
			f.activity = f.thinking
			f.end = c.Finish != "" || !stream
			if f.end {
				err = finish(c.Finish, "STOP")
			}
			return
		}
		if !stream {
			err = errors.New("模型没有返回结果")
		}
	}
	return
}
