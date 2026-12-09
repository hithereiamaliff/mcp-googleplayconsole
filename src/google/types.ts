/**
 * The parts of Google's Play API responses this server reads. Fields are
 * optional because Google leaves out empty ones. Resources the model may want
 * to send back (subscriptions, products...) are passed through as plain JSON
 * and are not typed here.
 */

// ---- Publishing (androidpublisher v3) -----------------------------------------

export type ReleaseStatus = 'draft' | 'inProgress' | 'halted' | 'completed';

export interface LocalizedText {
  language: string;
  text: string;
}

export interface CountryTargeting {
  countries?: string[];
  includeRestOfWorld?: boolean;
}

export interface Release {
  name?: string;
  versionCodes?: string[];
  status?: ReleaseStatus | string;
  userFraction?: number;
  releaseNotes?: LocalizedText[];
  countryTargeting?: CountryTargeting;
  inAppUpdatePriority?: number;
  [extra: string]: unknown;
}

export interface Track {
  track?: string;
  releases?: Release[];
}

/** applications.tracks.releases.list (review state of each release, no edit needed). */
export interface ReleaseSummary {
  releaseName?: string;
  track?: string;
  activeArtifacts?: Array<{ versionCode?: number | string }>;
  releaseLifecycleState?: string;
}

export interface Testers {
  googleGroups?: string[];
}

export interface CountryAvailability {
  countries?: Array<{ countryCode?: string }>;
  restOfWorld?: boolean;
  syncWithProduction?: boolean;
}

export interface Listing {
  language?: string;
  title?: string;
  shortDescription?: string;
  fullDescription?: string;
  video?: string;
}

export interface AppDetails {
  defaultLanguage?: string;
  contactEmail?: string;
  contactPhone?: string;
  contactWebsite?: string;
}

export interface ListingImage {
  id?: string;
  url?: string;
  sha1?: string;
  sha256?: string;
}

export interface Bundle {
  versionCode?: number;
  sha1?: string;
  sha256?: string;
}

export interface Apk {
  versionCode?: number;
  binary?: { sha1?: string; sha256?: string };
}

export interface Timestamp {
  seconds?: string;
  nanos?: number;
}

export interface Review {
  reviewId?: string;
  authorName?: string;
  comments?: Array<{
    userComment?: {
      text?: string;
      originalText?: string;
      lastModified?: Timestamp;
      starRating?: number;
      reviewerLanguage?: string;
      device?: string;
      androidOsVersion?: number;
      appVersionCode?: number;
      appVersionName?: string;
      thumbsUpCount?: number;
      thumbsDownCount?: number;
    };
    developerComment?: { text?: string; lastModified?: Timestamp };
  }>;
}

// ---- Reporting (playdeveloperreporting v1beta1) --------------------------------

export interface DateTimeParts {
  year?: number;
  month?: number;
  day?: number;
  hours?: number;
  timeZone?: { id?: string };
}

export interface MetricsRow {
  aggregationPeriod?: string;
  startTime?: DateTimeParts;
  dimensions?: Array<{ dimension?: string; stringValue?: string; int64Value?: string; valueLabel?: string }>;
  metrics?: Array<{ metric?: string; decimalValue?: { value?: string }; decimalValueConfidenceInterval?: unknown }>;
}

export interface FreshnessInfo {
  freshnesses?: Array<{ aggregationPeriod?: string; latestEndTime?: DateTimeParts }>;
}

export interface MetricSetInfo {
  name?: string;
  freshnessInfo?: FreshnessInfo;
}

export interface ReportingApp {
  name?: string;
  packageName?: string;
  displayName?: string;
}

export interface ErrorIssue {
  name?: string;
  type?: string;
  cause?: string;
  location?: string;
  errorReportCount?: string;
  distinctUsers?: string;
  lastErrorReportTime?: string;
  firstOsVersion?: { apiLevel?: string };
  lastOsVersion?: { apiLevel?: string };
  firstAppVersion?: { versionCode?: string };
  lastAppVersion?: { versionCode?: string };
  issueUri?: string;
  errorReportCountPercentage?: number;
  distinctUsersPercentage?: number;
}

export interface ErrorReport {
  name?: string;
  type?: string;
  reportText?: string;
  issue?: string;
  eventTime?: string;
  deviceModel?: { deviceId?: { buildBrand?: string; buildDevice?: string }; marketingName?: string };
  osVersion?: { apiLevel?: string };
  appVersion?: { versionCode?: string };
  vcsInformation?: string;
}

export interface Anomaly {
  name?: string;
  metricSet?: string;
  timelineSpec?: { aggregationPeriod?: string; startTime?: DateTimeParts; endTime?: DateTimeParts };
  dimensions?: MetricsRow['dimensions'];
  metric?: { metric?: string; decimalValue?: { value?: string } };
}
