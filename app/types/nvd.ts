export interface NvdCvssMetric {
  version: string;
  source: string;
  type: string;
  score: string | null;
  severity: string;
  vector: string;
}

export interface NvdAffectedProduct {
  vendor: string;
  product: string;
  packageName: string;
  defaultStatus: string;
  cpes: string[];
}

export interface NvdReference {
  url: string;
  source: string;
}

export interface NvdSsvcAssessment {
  role: string;
  version: string;
  options: { name: string; value: string }[];
}

export interface NvdVulnerability {
  id: string;
  source: string;
  published: string;
  lastModified: string;
  status: string;
  description: string;
  metrics: NvdCvssMetric[];
  weaknesses: string[];
  affectedProducts: NvdAffectedProduct[];
  references: NvdReference[];
  ssvcAssessments: NvdSsvcAssessment[];
}

export interface NvdVulnerabilityReport {
  rangeStart: string;
  rangeEnd: string;
  generatedAt: string;
  totalResults: number;
  vulnerabilities: NvdVulnerability[];
  countLabel: string;
}
