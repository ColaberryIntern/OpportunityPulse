// Colaberry service catalog - the services we bid, with the keywords and NAICS
// codes that drive the (advisory) opportunity match.
//
// SOURCE OF TRUTH: the Service Catalog screen (copied 2026-11-05). Only the
// services that have keywords + NAICS filled in are listed; the catalog's
// description-only rows (Stakeholder Communication, User Role Management, ...)
// carry no match terms, so they cannot drive a match and are omitted. When the
// catalog changes, update this file - it is deliberately data, not logic.
//
// SUPPLEMENTAL_TERMS are NOT in the catalog. They are phrasings public buyers
// actually use for work the catalog already covers, taken from the 45 open
// bids a lead-gen vendor sent on 2026-10-23 (e.g. "resource augmentation",
// "temporary IT professionals", "longitudinal data system"). Each maps to an
// existing service id. Promote them into the catalog or delete them; they
// should not grow into a second catalog. A few more came from South
// Carolina's open SCEIS titles on 2026-11-05 ("information system", ERP).

const SERVICE_CATALOG = [
  {
    id: 'gov_proposal_capture',
    name: 'Government Proposal Development & Capture Support',
    category: 'Consulting',
    keywords: ['proposal development', 'rfp response', 'bid writing', 'capture management', 'grant writing', 'government contracting', 'solicitation response', 'technical writing', 'past performance', 'demo pilot'],
    naics: ['541611', '541990', '541618', '541511'],
  },
  {
    id: 'managed_data_bi',
    name: 'Managed Data Services & BI Modernization',
    category: 'Data',
    keywords: ['data engineering', 'data pipeline', 'etl', 'dashboards', 'business intelligence', 'reporting', 'data warehouse', 'bi modernization', 'databricks', 'microsoft fabric', 'data visualization', 'managed data services'],
    naics: ['518210', '541512', '541511', '541519'],
  },
  {
    id: 'data_talent_pipeline',
    name: 'Data Talent Pipeline (Hire-Train-Deploy)',
    category: 'Staffing',
    keywords: ['talent pipeline', 'apprenticeship', 'internship', 'hire train deploy', 'recruiting', 'talent acquisition', 'workforce pipeline', 'data talent', 'reskilling', 'direct placement'],
    naics: ['561311', '561320', '611420', '611430'],
  },
  {
    id: 'staff_augmentation',
    name: 'Consulting & Staff Augmentation (Embedded Architects / Data Talent)',
    category: 'Staffing',
    keywords: ['staff augmentation', 'contingent staffing', 'embedded team', 'technical leadership', 'it staffing', 'consulting', 'managed services', 'subject matter expert', 'architecture review', 'data engineering staffing'],
    naics: ['541512', '541511', '561320', '541690'],
  },
  {
    id: 'analytics_training_placement',
    name: 'Data Analytics & BI Training with Job Placement',
    category: 'Training',
    keywords: ['data analytics training', 'data science', 'business intelligence', 'sql', 'python', 'machine learning', 'bootcamp', 'workforce development', 'job placement', 'career training', 'power bi', 'tableau'],
    naics: ['611420', '611430', '561311'],
  },
  {
    id: 'workforce_ai_upskilling',
    name: 'Workforce AI Upskilling & Architect Accelerator',
    category: 'Training',
    keywords: ['training', 'upskilling', 'reskilling', 'workforce development', 'professional development', 'ai training', 'instructor-led training', 'e-learning', 'certification preparation', 'curriculum development', 'corporate training'],
    naics: ['611430', '611420', '541690'],
  },
  {
    id: 'ai_agents_workforce',
    name: 'AI Agents & Managed AI Workforce',
    category: 'AI',
    keywords: ['ai agents', 'intelligent automation', 'autonomous agents', 'agentic ai', 'virtual assistant', 'ai operations', 'process automation', 'llm agents', 'reporting automation', 'orchestration', 'conversational ai', 'chatbot', 'contact center', 'ivr', 'voice ai', 'customer service automation'],
    naics: ['541511', '541512', '518210', '541519'],
  },
  {
    id: 'enterprise_ai_modernization',
    name: 'Enterprise AI Build & System Modernization',
    category: 'IT',
    keywords: ['custom software development', 'application development', 'web application', 'legacy modernization', 'system integration', 'api development', 'cloud migration', 'case management system', 'records management', 'software engineering', 'workflow automation', 'ivr', 'interactive voice response', 'contact center', 'telephony integration', 'voice recognition', 'conversational ai'],
    naics: ['541511', '541512', '541519', '518210'],
  },
  {
    id: 'ai_pilot_poc',
    name: 'AI Production Pilot / Proof of Concept',
    category: 'AI',
    keywords: ['proof of concept', 'pilot', 'prototype', 'generative ai', 'large language model', 'workflow automation', 'process automation', 'ai integration', 'evaluation', 'poc', 'voice recognition', 'ivr', 'interactive voice response', 'conversational ai', 'chatbot', 'virtual assistant', 'natural language processing', 'nlp', 'speech-to-text', 'voice ai'],
    naics: ['541511', '541512', '541690'],
  },
  {
    id: 'ai_readiness_assessment',
    name: 'AI Opportunity & Readiness Assessment',
    category: 'Consulting',
    keywords: ['ai readiness assessment', 'ai strategy', 'feasibility study', 'roadmap', 'workflow assessment', 'opportunity analysis', 'digital transformation', 'ai governance', 'roi analysis', 'advisory'],
    naics: ['541611', '541618', '541690', '541512'],
  },
];

const SUPPLEMENTAL_TERMS = {
  workforce_ai_upskilling: ['software training'],
  staff_augmentation: ['resource augmentation', 'temporary it', 'it professional', 'it professionals', 'it consultant', 'it consulting', 'it services', 'managed it', 'technical support', 'systems engineer', 'it resources', 'information technology professional', 'computer engineering', 'agile team', 'on-call it', 'consultant roster'],
  managed_data_bi: ['data management', 'data platform', 'data analytics', 'analytics platform', 'data system', 'longitudinal data', 'database', 'data hub', 'data utility', 'health information exchange', 'claims database', 'knowledge management', 'data integration', 'decision-support', 'decision support', 'web mapping', 'labor data', 'market intelligence', 'data services', 'data consulting', 'data and analytics', 'data exchange', 'information system'],
  enterprise_ai_modernization: ['modernization', 'migration', 'software systems', 'software development', 'web portal', 'statewide portal', 'it master', 'it strategic plan', 'information technology', 'sharepoint', 'aws', 'azure', 'cloud services', 'erp', 'peoplesoft', 'ellucian'],
  ai_pilot_poc: ['artificial intelligence', 'ai-powered', 'ai solution', 'ai systems', ' ai '],
};

module.exports = { SERVICE_CATALOG, SUPPLEMENTAL_TERMS };
