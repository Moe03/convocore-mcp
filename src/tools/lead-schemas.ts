/**
 * Lead fields as the public API names them (vg-docker leads-routers / firebase.ts). The single-lead
 * endpoints use name / email / phone + metaData; bulk, group and outbound endpoints use userName /
 * userEmail / userPhone. The API silently drops unknown keys, so these are strict.
 */
import { z } from 'zod';

const str = (description: string) => z.string().describe(description).optional();

const STAGES = [
  'new',
  'engaged',
  'email_sent',
  'follow_up',
  'info_req',
  'demo_req',
  'demo_conf',
  'demo_done',
  'proposal',
  'negotiation',
  'trial',
  'won',
  'lost',
] as const;

const details = {
  notes: str('Free-text notes.'),
  source: str('Where the lead came from, e.g. "website".'),
  stage: z.enum(STAGES).describe('CRM pipeline stage.').optional(),
  value: z.union([z.number(), z.string()]).describe('Budget or deal value.').optional(),
  currency: str('Currency of value, e.g. "USD".'),
  expectedCloseDate: str('Expected close date (ISO date).'),
  subIndustry: str('Sub-industry.'),
  language: str('Preferred language.'),
  linkedIn: str('LinkedIn profile or company page URL.'),
  facebook: str('Facebook profile or page URL.'),
  instagram: str('Instagram handle or URL.'),
  demoDate: str('Scheduled demo date.'),
  demoTime: str('Scheduled demo time.'),
  demoLink: str('Demo meeting link.'),
  lostReason: str('Why the lead was lost.'),
};

/** leads_write create / update. */
export const CrmLeadSchema = z
  .object({
    name: str('Full name.'),
    email: str('Email address.'),
    phone: str('Phone number in E.164, e.g. +15551234567.'),
    metaData: z
      .object({
        address: str('Postal address.'),
        company: str('Company name.'),
        website: str('Website URL.'),
        ...details,
      })
      .strict()
      .describe('Everything else about the lead.')
      .optional(),
  })
  .strict();

const userFields = {
  userName: str('Full name.'),
  userEmail: str('Email address.'),
  userPhone: str('Phone number in E.164, e.g. +15551234567.'),
  userAddress: str('Postal address.'),
  userCompany: str('Company name.'),
  userWebsite: str('Website URL.'),
  userProfilePic: str('Profile picture URL.'),
  lastActivityDate: z.union([z.string(), z.number()]).describe('Last activity (ISO date or unix seconds).').optional(),
  ...details,
};

/** leads_write import_bulk. */
export const ImportLeadSchema = z.object(userFields).strict();

/** lead_groups_write create. */
export const GroupLeadSchema = z
  .object({ ...userFields, tags: z.array(z.string()).describe('Tags on the lead.').optional() })
  .strict();

/** contact_leads: whole lead objects from leads_read are forwarded so the agent can personalise. */
export const OutboundLeadSchema = z
  .object({
    ...userFields,
    phone: str('Alternative to userPhone, E.164.'),
    userID: str('Lead id; used as the number when it is one (starts with +).'),
    tags: z.array(z.string()).describe('Tags on the lead.').optional(),
  })
  .passthrough();
