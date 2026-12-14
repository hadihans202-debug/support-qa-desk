function quote(value) {
  return value.split('\n').map((line) => '    ' + line).join('\n');
}

export function bugBrief({ total, conversations }) {
  const problems = conversations.map((item) => {
    const { category, severity, evidence, notes, reviewedAt } = item.review;
    const cited = new Set(evidence);
    return [
      '## Conversation #' + item.id,
      '',
      '- Category: ' + category,
      '- Severity: ' + severity,
      '- Channel: ' + item.channel,
      '- Prompt version: ' + item.promptVersion.replace(/[<>]/g, ''),
      '- Reviewed at: ' + reviewedAt,
      '',
      'Reviewer finding',
      '',
      quote(notes),
      '',
      'Cited transcript lines',
      '',
      ...item.messages.filter(({ index }) => cited.has(index)).flatMap(({ index, role, text }) =>
        [quote('#' + index + ' ' + role + ': ' + text), '']),
    ].join('\n');
  });
  return ['# Support QA incident', '', 'Showing ' + conversations.length + ' of ' + total + ' reviewed failures.',
    '', 'The transcript excerpts below have pattern-based redaction. Review the export before sharing.',
    '', ...problems].join('\n') + '\n';
}
