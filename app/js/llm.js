// Optional user-key LLM explainer for complex sentences & idioms

export async function explainSentenceWithLLM({ sentence, targetWord, idiom, settings }) {
  if (!settings.llmKey) {
    throw new Error('Не указан API-ключ в Настройках.');
  }

  const prompt = [
    'Ты опытный преподаватель японского языка для русскоязычного ученика уровня JLPT N4–N3.',
    'Разбери предложение из ранобэ Mushoku Tensei (無職転生):',
    `Предложение: ${sentence}`,
    targetWord ? `Выделенное слово: ${targetWord}` : '',
    idiom ? `Устойчивое выражение: ${idiom.expr} (${idiom.meaning_ru})` : '',
    '',
    'Ответь кратко и структурированно на русском:',
    '1. Естественный перевод всего предложения.',
    '2. Устойчивые обороты, идиомы (慣用句) и оттенки речи (повседневное / книжное / грубое) — если есть.',
    '3. Разбор ключевой грамматики N4–N3 / N2 (формы глаголов, частицы, определительные обороты вроде が→の).'
  ].filter(Boolean).join('\n');

  if (settings.llmProvider === 'gemini') {
    const model = settings.llmModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.llmKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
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
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llmKey}`
    },
    body: JSON.stringify({
      model: settings.llmModel || 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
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
