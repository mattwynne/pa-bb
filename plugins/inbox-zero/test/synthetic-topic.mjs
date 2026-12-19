export function syntheticTopic(title, evidenceIds) {
  return { title, question: `What should we do about ${title}?`, reason: 'The original establishes this decision.',
    evidenceIds, screening: { handling: 'Review', routing: 'Current mailbox', responsible: 'Owner', remaining: title } };
}
