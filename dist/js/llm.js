// Optional user-key LLM explainer & multi-turn chat for sentences & idioms

export function buildSentenceContextPreamble({ sentence, targetWord, idiom } = {}) {
  return [
    'Ты опытный преподаватель японского языка для русскоязычного ученика уровня JLPT N4–N3.',
    'Мы разбираем предложение из ранобэ Mushoku Tensei (無職転生):',
    `Предложение: ${sentence}`,
    targetWord ? `Выделенное слово: ${targetWord}` : '',
    idiom ? `Устойчивое выражение: ${idiom.expr} (${idiom.meaning_ru})` : '',
    'Отвечай на русском, кратко и по делу.'
  ].filter(Boolean).join('\n');
}

export function buildAutoAnalysisPrompt({ targetWord } = {}) {
  return [
    targetWord ? `Сделай разбор предложения (особенно в контексте слова «${targetWord}»):` : 'Сделай разбор предложения:',
    '1. Естественный перевод всего предложения.',
    '2. Устойчивые обороты, идиомы (慣用句) и оттенки речи (повседневное / книжное / грубое) — если есть.',
    '3. Разбор ключевой грамматики N4–N3 / N2 (формы глаголов, частицы, определительные обороты вроде が→の).'
  ].join('\n');
}

export async function chatWithLLM({ messages, settings }) {
  if (!settings?.llmKey) {
    throw new Error('Не указан API-ключ в Настройках.');
  }
  if (!Array.isArray(messages) || !messages.length) {
    throw new Error('Пустой запрос к ИИ.');
  }

  if (settings.llmProvider === 'gemini') {
    const model = settings.llmModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.llmKey)}`;
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents,
        generationConfig: { temperature: 0.3 }
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 180)}`);
    }
    const json = await res.json();
    const out = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!out) throw new Error('Пустой ответ от Gemini API');
    return out.trim();
  }

  const endpoint = settings.llmEndpoint || 'https://api.openai.com/v1/chat/completions';
  const apiMessages = messages.map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: m.content
  }));
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llmKey}`
    },
    body: JSON.stringify({
      model: settings.llmModel || 'gpt-4o-mini',
      messages: apiMessages,
      temperature: 0.3
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`API ${res.status}: ${errText.slice(0, 180)}`);
  }
  const json = await res.json();
  const out = json.choices?.[0]?.message?.content;
  if (!out) throw new Error('Пустой ответ от API');
  return out.trim();
}

export async function explainSentenceWithLLM({ sentence, targetWord, idiom, settings }) {
  const prompt = `${buildSentenceContextPreamble({ sentence, targetWord, idiom })}\n\n${buildAutoAnalysisPrompt({ targetWord })}`;
  return chatWithLLM({
    messages: [{ role: 'user', content: prompt }],
    settings
  });
}
