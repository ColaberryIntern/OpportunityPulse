module.exports = (sequelize) => {
  const { DataTypes } = require('sequelize');

  const BonfireOpportunity = sequelize.define('BonfireOpportunity', {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    title: {
      type: DataTypes.STRING(500),
      allowNull: false,
    },
    agency: {
      type: DataTypes.STRING(300),
      allowNull: true,
    },
    description: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    categoryRaw: {
      type: DataTypes.STRING(200),
      allowNull: true,
      field: 'category_raw',
    },
    aiCategory: {
      type: DataTypes.STRING(50),
      allowNull: true,
      field: 'ai_category',
    },
    fitScore: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'fit_score',
    },
    priorityScore: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'priority_score',
    },
    automationPotential: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'automation_potential',
    },
    revenueWeight: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'revenue_weight',
    },
    repeatability: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    easeOfEntry: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'ease_of_entry',
    },
    estimatedValue: {
      type: DataTypes.BIGINT,
      allowNull: true,
      field: 'estimated_value',
    },
    recommendedProduct: {
      type: DataTypes.STRING(100),
      allowNull: true,
      field: 'recommended_product',
    },
    signals: {
      type: DataTypes.JSONB,
      defaultValue: [],
    },
    closeDate: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'close_date',
    },
    sourceUrl: {
      type: DataTypes.TEXT,
      allowNull: true,
      field: 'source_url',
    },
    rawText: {
      type: DataTypes.TEXT,
      allowNull: true,
      field: 'raw_text',
    },
    strategy: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    enrichedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'enriched_at',
    },
    enrichmentVersion: {
      type: DataTypes.INTEGER,
      defaultValue: 1,
      field: 'enrichment_version',
    },
    enrichmentHash: {
      type: DataTypes.STRING(64),
      allowNull: true,
      field: 'enrichment_hash',
    },
    externalId: {
      type: DataTypes.STRING(200),
      allowNull: true,
      field: 'external_id',
    },
    overview: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    submissionRequirements: {
      type: DataTypes.JSONB,
      allowNull: true,
      field: 'submission_requirements',
    },
    attachmentsFetchedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'attachments_fetched_at',
    },
    // v0.8 — pursuit state machine. Readiness % only computed when
    // pursuit_status='pursuing' and attachments are present.
    pursuitStatus: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: 'none',
      field: 'pursuit_status',
    },
    pursuedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'pursued_at',
    },
    pursuedBy: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'pursued_by',
    },
    // Disqualification verdict (BID / NO_BID / CONDITIONAL + reason). Set by the
    // disqualification engine; surfaced as a label on the card + in the digest.
    vetVerdict: {
      type: DataTypes.JSONB,
      allowNull: true,
      field: 'vet_verdict',
    },
    // Which portal the row came from. 'bonfire' for scraped/uploaded Bonfire
    // rows; a GOV_BID_SOURCES name (sam_gov, sc_scbo...) for a gov bid promoted
    // into the pursuit flow by govPursuitBridge.service.js.
    source: {
      type: DataTypes.STRING(30),
      allowNull: false,
      defaultValue: 'bonfire',
      field: 'source',
    },
    // opportunities.id a promoted gov bid came from (NULL for Bonfire rows).
    originOpportunityId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'origin_opportunity_id',
    },
    // ---- Phase 2 deadline evidence -------------------------------------
    // EFFECTIVE (published) — written only together, only on verification.
    // closeDateVerifiedAt NULL means UNVERIFIED, including every legacy row.
    closeDateVerifiedAt: { type: DataTypes.DATE, allowNull: true, field: 'close_date_verified_at' },
    closeDateVerifiedSource: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_verified_source' },
    // LATEST SUCCESSFUL OBSERVATION — not moved by a failed fetch.
    closeDateObservedAt: { type: DataTypes.DATE, allowNull: true, field: 'close_date_observed_at' },
    closeDateObservationUtc: { type: DataTypes.DATE, allowNull: true, field: 'close_date_observation_utc' },
    closeDateObservationConfidence: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_observation_confidence' },
    closeDateRaw: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_raw' },
    closeDateTimezone: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_timezone' },
    closeDateTimezoneSource: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_timezone_source' },
    closeDateOffsetMinutes: { type: DataTypes.INTEGER, allowNull: true, field: 'close_date_offset_minutes' },
    closeDateUncertainty: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_uncertainty' },
    closeDateLastObservationId: { type: DataTypes.UUID, allowNull: true, field: 'close_date_last_observation_id' },
    closeDateVerifiedObservationId: { type: DataTypes.UUID, allowNull: true, field: 'close_date_verified_observation_id' },
    closeDateAuthority: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_authority' },
    closeDateAuthorityEvidence: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_authority_evidence' },
    closeDateObservationOutcome: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_observation_outcome' },
    closeDateVerificationBasis: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_verification_basis' },
    closeDateSourceState: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_source_state' },
    // FETCH ATTEMPT — distinct from observation.
    closeDateFetchAttemptedAt: { type: DataTypes.DATE, allowNull: true, field: 'close_date_fetch_attempted_at' },
    closeDateFetchStatus: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_fetch_status' },
    closeDateFetchError: { type: DataTypes.TEXT, allowNull: true, field: 'close_date_fetch_error' },
    // STRUCTURED EVIDENCE.
    closeDateCandidates: { type: DataTypes.JSONB, allowNull: true, field: 'close_date_candidates' },
    closeDateConservativeUtc: { type: DataTypes.DATE, allowNull: true, field: 'close_date_conservative_utc' },
    closeDateSuperseded: { type: DataTypes.JSONB, allowNull: true, field: 'close_date_superseded' },
  }, {
    tableName: 'bonfire_opportunities',
    timestamps: true,
    underscored: true,
    indexes: [
      { fields: ['ai_category'] },
      { fields: ['priority_score'] },
      { fields: ['close_date'] },
      { fields: ['enriched_at'] },
      // Partial unique index lives in the migration (Sequelize doesn't express the
      // WHERE clause cleanly here). This entry documents intent for sync({alter:true}).
      { fields: ['external_id'] },
    ],
  });

  BonfireOpportunity.associate = (models) => {
    BonfireOpportunity.hasMany(models.BonfireOpportunityTag, {
      foreignKey: 'opportunity_id',
      as: 'tags',
      onDelete: 'CASCADE',
    });
    BonfireOpportunity.hasMany(models.BonfirePipeline, {
      foreignKey: 'opportunity_id',
      as: 'pipelineEntries',
      onDelete: 'CASCADE',
    });
  };

  return BonfireOpportunity;
};
