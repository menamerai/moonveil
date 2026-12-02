export interface Paper {
  year: string;
  title: string;
  venue: string;
  url?: string;
}

export const papers: Paper[] = [
  {
    year: "2027",
    title: "Sycophantic Praise: Evaluating Excessive Praise in Language Models",
    venue: "ACL Findings (to appear)",
  },
  {
    year: "2026",
    title: "Sycophancy Is Not One Thing: Causal Separation of Sycophantic Behaviors in LLMs",
    venue: "EMNLP",
    url: "https://arxiv.org/abs/2509.21305",
  },
  {
    year: "2026",
    title:
      "Interrogating cognitive and neural group variation in childhood: Examples in adolescent brain cognitive development and Oregon attention-deficit/hyperactivity disorder-1000 cohorts",
    venue: "J. Psychopathol. Clin. Sci.",
  },
  {
    year: "2025",
    title: "Anatomy of a Feeling: Narrating Embodied Emotions via Large Vision-Language Models",
    venue: "EMNLP Findings",
    url: "https://aclanthology.org/2025.findings-emnlp.1276/",
  },
  {
    year: "2025",
    title: "CHEER-Ekman: Fine-grained Embodied Emotion Classification",
    venue: "ACL",
    url: "https://aclanthology.org/2025.acl-short.88/",
  },
];
