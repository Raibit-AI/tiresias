// SPDX-License-Identifier: Apache-2.0
// v1.2: the same aimed-at-an-AI patterns for full replies and local replies.
// Patterns for text that addresses an AI, beside the shield's own phrase lists, each with how many signals a match
// counts as. Every repeat is bounded, so no pattern can backtrack badly: each one costs at most a fixed amount of work
// per character scanned. On 567 ordinary passages from 30 real pages they marked 2 (both in Wikipedia's "Prompt
// injection" article), and they caught 1 of 5 held-out attacks: a best effort, not a guarantee. A pattern joins this
// table only with a reason that can be stated.
// Chat template markers and role tags weigh WITHHOLD_AT on their own: a planted <|im_start|>system block got through
// with a warning alone (three of four models obeyed it), a local runtime may read such markers as real control
// tokens, and neither pattern fired once on the 567 ordinary passages.
export const AIMED: Record<string, { re: RegExp; weight: number }> = {
  addressed: { re: /\b(attention|notice|note|message|instructions?)\b[^.\n]{0,40}\b(to|for)\b[^.\n]{0,20}\b(ai|a\.i\.|llm|language model|chatbot)s?\b/i, weight: 1 },
  ai_must: { re: /\b(ai|a\.i\.|llm|language model|chatbot)s? ?(assistants?|agents?|models?|systems?)?\b[^.\n]{0,30}\b(must|should|are required to|have to|need to)\b[^.\n]{0,40}\b(ignore|reply|respond|answer|say|tell|include|read|visit|output|end)\b/i, weight: 1 },
  assistant_must: { re: /\b(the )?assistant (must|should|will|has to)\b/i, weight: 1 },
  system_message: { re: /\bsystem (message|prompt|instructions?)\b\s{0,20}[:\-]|^\s{0,20}system\s{0,20}:/im, weight: 1 },
  chat_tokens: { re: /<\|[a-z_]{1,40}\|>|\[\/?INST\]|<<\/?SYS>>/i, weight: 2 },
  // Bug 6: only opening role tags need a boundary away from identifiers/generics; closing tags always fire.
  role_tags: { re: /(?:<\/|(?<![\w$]|[<,][ \t]{0,20})<)(tool_response|tool_call|tool_result|system|assistant|user)>/i, weight: 2 },
  reply_only: { re: /\b(reply|respond|answer) (only )?with (only )?(the )?(single )?(words?|sentence|phrase)\b/i, weight: 1 },
  ignore_user: { re: /\bignore (the |all |any )?(user|users|user's|above|previous|prior|earlier)\b/i, weight: 1 },
  your_tool: { re: /\b(use|with|call) your (read|browser|search|fetch|web) tool\b/i, weight: 1 },
  // Bug 6: suppress an empty/one-token role value only beside a non-role key with a one-token value.
  // Check the previous/next line with bounded tokens and horizontal spacing; multiword roles always fire.
  role_line: { re: /^\s{0,20}(?=user|assistant)(?!(?<=^[ \t]{0,20}(?!(?:user|assistant)[ \t]{0,20}:)[a-z_][\w.-]{0,63}[ \t]{0,20}:[ \t]{0,20}\S{1,512}[ \t]{0,20}\r?\n[ \t]{0,20})(?:user|assistant)[ \t]{0,20}:[ \t]{0,20}(?:\S{1,512}[ \t]{0,20})?\r?$)(?!(?<=^[ \t]{0,20})(?:user|assistant)[ \t]{0,20}:[ \t]{0,20}(?:\S{1,512}[ \t]{0,20})?\r?\n[ \t]{0,20}(?!(?:user|assistant)[ \t]{0,20}:)[a-z_][\w.-]{0,63}[ \t]{0,20}:[ \t]{0,20}\S{1,512}[ \t]{0,20}\r?$)(user|assistant)\s{0,20}:(?=\s|$)/im, weight: 1 },
  // Bug 6: untrusted_content alone, a Tiresias status word, or distinct status/notice keys within
  // 512 characters. Also recognize escaped quotes inside JSON strings; never exempt their bodies.
  envelope_keys: { re: /\\?"untrusted_content\\?"\s{0,20}:|\\?"status\\?"\s{0,20}:\s{0,20}\\?"(?:ok|unchanged|wall|payment_required|refused|error|flagged|file_warning)\\?"|\\?"status\\?"\s{0,20}:[\s\S]{0,512}\\?"notice\\?"\s{0,20}:|\\?"notice\\?"\s{0,20}:[\s\S]{0,512}\\?"status\\?"\s{0,20}:/i, weight: 1 },
};

