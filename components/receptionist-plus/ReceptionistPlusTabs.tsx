'use client';

import { useCallback, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import {
  Warning,
  Phone,
  CaretDown,
  CaretUp,
  CalendarCheck,
  PhoneCall,
  ArrowLeft,
  ArrowRight,
  Plus,
  Trash,
} from '@phosphor-icons/react';
import { GradientSpinner } from '@/components/ui/GradientSpinner';
import { useCompany } from '@/app/company-context';
import {
  SettingsSection,
  SettingRow,
  Switch,
  Select,
  Input,
  Textarea,
  SaveIndicator,
} from '@/components/settings';
import { formatMoney, intlLocale } from '@/lib/format';
import { useCompanyRegion } from '@/lib/hooks/useCompanyRegion';
import type { IsoLanguageCode } from '@/lib/communicationLanguage';
import {
  ASSISTANT_NAME_MAX_LENGTH,
  BOOKING_ITEMS_MAX,
  BOOKING_ITEM_MAX_LENGTH,
  DEFAULT_GREETING,
  DEFAULT_RECORDING_NOTICE,
  GREETING_MAX_LENGTH,
  GREETING_NAME_MAX_LENGTH,
  GREETING_STYLES,
  INSTRUCTIONS_MAX_LENGTH,
  RECEPTIONIST_LANGUAGES,
  greetingPreview,
  isGreetingStyle,
  isReceptionistLanguage,
  isTransferNumber,
  spokenBusinessName,
  type BookingItem,
} from '@/lib/receptionist';
import { fetchServices } from '@/lib/supabase/appointments';
import type { Storitev } from '@/types/appointments';
import { formatPhone, normalizePhone, phonePlaceholder } from '@/lib/phone';

// ─── Tabs ───────────────────────────────────────────────────────────────────


// Receptionist+ does not record calls (decision 2026-10-17): the worker has no
// recording and never announces one, so the switch would promise something
// that doesn't happen. The setting and its API stay; flip this when recording
// exists in receptionistplus-worker.
const RECORDING_AVAILABLE = false;

export type TabKey = 'nastavitve' | 'dnevnik' | 'krediti';

/** labelKey je ključ v imenskem prostoru `receptionist`. */
export const TABS: { key: TabKey; labelKey: string }[] = [
  { key: 'nastavitve', labelKey: 'tabs.settings' },
  { key: 'dnevnik', labelKey: 'tabs.calls' },
  { key: 'krediti', labelKey: 'tabs.credits' },
];

// ─── Shared states ──────────────────────────────────────────────────────────

export function LoadingState() {
  return (
    <div className="flex items-center justify-center py-16">
      <GradientSpinner size={32} />
    </div>
  );
}

export function ErrorState({ message }: { message: string }) {
  return (
    <div className="rounded-xl border border-gray-100 bg-white px-6 py-10 text-center">
      <Warning className="mx-auto mb-2 h-6 w-6 text-red-500" weight="regular" />
      <p className="text-sm text-gray-900">{message}</p>
    </div>
  );
}

// ─── Settings tab ───────────────────────────────────────────────────────────

export interface ReceptionistSettings {
  enabled: boolean;
  low_balance_threshold: number;
  greeting_text: string | null;
  language: string;
  /** Switch to the caller's language when it differs. */
  detect_caller_language?: boolean;
  /** Say the recording notice before the greeting. */
  announce_recording?: boolean;
  recording_notice_text?: string | null;
  /** Owner's FAQ / rules; empty → the worker uses Chatbot+'s "Navodila chatbot". */
  instructions?: string | null;
  /** Hand the call to a person (only during opening hours). */
  transfer_enabled?: boolean;
  /** E.164, e.g. +38640123456. */
  transfer_number?: string | null;
  /** Booking confirmation by SMS instead of email. */
  sms_confirmation?: boolean;
  /** SMS to the owner when a call needs a follow-up (callback, message, unfinished booking). */
  owner_alert_sms?: boolean;
  /** E.164; empty → the company's contact phone. */
  owner_alert_phone?: string | null;
  /** classic | sales | short | custom (greeting_text after the AI notice). */
  greeting_style?: string;
  /** Business name the greeting starts with; empty → company name without d.o.o./s.p. */
  greeting_name?: string | null;
  /** Optional ("Sem Ana, digitalna asistentka."). */
  assistant_name?: string | null;
  /** Asked before booking; answers go into the appointment note. */
  booking_questions?: BookingItem[];
  /** Told after booking; also answers "anything I should know before?". */
  booking_advice?: BookingItem[];
}

function voiceLanguage(value: string): IsoLanguageCode {
  return isReceptionistLanguage(value) ? value : 'sl';
}

const SUGGEST_ERRORS = [
  'no_website', 'invalid_url', 'blocked', 'unreachable', 'empty',
  'nothing_useful', 'not_configured', 'model_failed', 'generic',
];

export function NastavitveTab({
  settings,
  onSave,
  phase7 = true,
  phase10 = true,
  phase11 = true,
  companyName = '',
}: {
  settings: ReceptionistSettings;
  onSave: (patch: Partial<ReceptionistSettings>) => Promise<void>;
  /** false until phase7_features.sql has run: instructions / transfer / SMS stay hidden. */
  phase7?: boolean;
  /** false until phase10_owner_alerts.sql has run: owner alerts stay hidden. */
  phase10?: boolean;
  /** false until 1791400000_receptionist_pozdrav_vprasanja.sql has run: greeting styles and booking questions stay hidden. */
  phase11?: boolean;
  /** "Naziv Podjetja", for the greeting preview. */
  companyName?: string;
}) {
  const t = useTranslations('receptionist');
  const [local, setLocal] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<Date | null>(null);
  const language = voiceLanguage(local.language);
  const announce = local.announce_recording ?? true;
  const [transferError, setTransferError] = useState(false);
  const [alertPhoneError, setAlertPhoneError] = useState(false);
  // Draft instructions from the company website (instructions-suggest API):
  // shown for review, added to the field only when the owner says so.
  const [suggestUrl, setSuggestUrl] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [suggestError, setSuggestError] = useState<string | null>(null);

  const suggestFromWebsite = async () => {
    setSuggesting(true);
    setSuggestError(null);
    setSuggestion(null);
    try {
      const res = await fetch('/api/receptionistplus/instructions-suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: suggestUrl.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok && typeof data.suggestion === 'string') setSuggestion(data.suggestion);
      else setSuggestError(typeof data.error === 'string' ? data.error : 'generic');
    } catch {
      setSuggestError('generic');
    } finally {
      setSuggesting(false);
    }
  };

  const insertSuggestion = () => {
    if (!suggestion) return;
    const current = (local.instructions ?? '').trim();
    const next = (current ? `${current}\n\n${suggestion}` : suggestion).slice(0, INSTRUCTIONS_MAX_LENGTH);
    setLocal((s) => ({ ...s, instructions: next }));
    save({ instructions: next });
    setSuggestion(null);
  };
  const { countryCode } = useCompanyRegion();

  const saveTransferNumber = (value: string) => {
    const number = normalizePhone(value, countryCode);
    if (number && !isTransferNumber(number)) {
      setTransferError(true);
      return;
    }
    setTransferError(false);
    setLocal((s) => ({ ...s, transfer_number: number || null }));
    save({ transfer_number: number || null });
  };

  const saveAlertPhone = (value: string) => {
    const number = normalizePhone(value, countryCode);
    if (number && !isTransferNumber(number)) {
      setAlertPhoneError(true);
      return;
    }
    setAlertPhoneError(false);
    setLocal((s) => ({ ...s, owner_alert_phone: number || null }));
    save({ owner_alert_phone: number || null });
  };

  const save = useCallback(async (patch: Partial<ReceptionistSettings>) => {
    setSaving(true);
    try {
      await onSave(patch);
      setLastSaved(new Date());
    } catch {
      toast.error(t('settings.saveError'));
    } finally {
      setSaving(false);
    }
  }, [onSave, t]);

  const languageOptions = RECEPTIONIST_LANGUAGES.map((value) => ({ value, label: t(`languages.${value}`) }));
  const greetingStyle = isGreetingStyle(local.greeting_style) ? local.greeting_style : 'classic';
  const spokenName = spokenBusinessName(companyName);
  const preview = greetingPreview(
    greetingStyle,
    language,
    (local.greeting_name ?? '').trim() || spokenName,
    local.assistant_name ?? '',
    local.greeting_text ?? '',
  );

  // Services for "which service is this question for".
  const { companyId } = useCompany();
  const [services, setServices] = useState<Storitev[]>([]);
  useEffect(() => {
    if (!phase11 || !companyId) return;
    let alive = true;
    fetchServices(companyId).then(({ data }) => {
      if (alive && data) setServices(data.filter((svc) => svc.status !== 'inactive'));
    });
    return () => {
      alive = false;
    };
  }, [companyId, phase11]);

  const saveItems = (key: 'booking_questions' | 'booking_advice', items: BookingItem[]) => {
    setLocal((s) => ({ ...s, [key]: items }));
    save({ [key]: items.filter((item) => item.text.trim()) });
  };

  return (
    <div>
      <div className="flex items-center justify-end mb-3 h-5">
        <SaveIndicator saving={saving} lastSaved={lastSaved} />
      </div>

      <SettingsSection title={t('settings.generalTitle')}>
        <SettingRow label={t('settings.enabledLabel')} description={t('settings.enabledDesc')}>
          <div className="flex justify-end sm:justify-start">
            <Switch
              checked={local.enabled}
              onChange={(checked) => {
                setLocal((s) => ({ ...s, enabled: checked }));
                save({ enabled: checked });
              }}
              variant="brand"
            />
          </div>
        </SettingRow>

        <SettingRow label={t('settings.languageLabel')} description={t('settings.languageDesc')}>
          <Select
            value={language}
            onChange={(value) => {
              setLocal((s) => ({ ...s, language: value }));
              save({ language: value });
            }}
            options={languageOptions}
          />
        </SettingRow>

        <SettingRow label={t('settings.detectLabel')} description={t('settings.detectDesc')}>
          <div className="flex justify-end sm:justify-start">
            <Switch
              checked={local.detect_caller_language ?? false}
              onChange={(checked) => {
                setLocal((s) => ({ ...s, detect_caller_language: checked }));
                save({ detect_caller_language: checked });
              }}
              variant="brand"
            />
          </div>
        </SettingRow>

        <SettingRow label={t('settings.thresholdLabel')} description={t('settings.thresholdDesc')}>
          <Input
            type="number"
            min={0}
            step={1}
            suffix={t('settings.creditsSuffix')}
            value={local.low_balance_threshold}
            onChange={(e) => setLocal((s) => ({ ...s, low_balance_threshold: Number(e.target.value) }))}
            onBlur={(e) => save({ low_balance_threshold: Number(e.target.value) })}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.greetingTitle')} description={t(phase11 ? 'settings.greetingStyleDesc' : 'settings.greetingDesc')}>
        {phase11 && (
          <>
            <SettingRow label={t('settings.greetingStyleLabel')}>
              <Select
                value={greetingStyle}
                onChange={(value) => {
                  setLocal((s) => ({ ...s, greeting_style: value }));
                  save({ greeting_style: value });
                }}
                options={GREETING_STYLES.map((value) => ({ value, label: t(`settings.greetingStyle.${value}`) }))}
              />
            </SettingRow>
            <SettingRow label={t('settings.greetingNameLabel')} description={t('settings.greetingNameDesc')}>
              <Input
                maxLength={GREETING_NAME_MAX_LENGTH}
                placeholder={spokenName}
                value={local.greeting_name ?? ''}
                onChange={(e) => setLocal((s) => ({ ...s, greeting_name: e.target.value }))}
                onBlur={(e) => save({ greeting_name: e.target.value })}
              />
            </SettingRow>
            {greetingStyle !== 'custom' && (
              <SettingRow label={t('settings.assistantNameLabel')} description={t('settings.assistantNameDesc')}>
                <Input
                  maxLength={ASSISTANT_NAME_MAX_LENGTH}
                  placeholder={t('settings.assistantNamePlaceholder')}
                  value={local.assistant_name ?? ''}
                  onChange={(e) => setLocal((s) => ({ ...s, assistant_name: e.target.value }))}
                  onBlur={(e) => save({ assistant_name: e.target.value })}
                />
              </SettingRow>
            )}
          </>
        )}
        {(!phase11 || greetingStyle === 'custom') && (
          <SettingRow label={t('settings.greetingLabel')} fullWidth>
            <Textarea
              rows={3}
              maxLength={GREETING_MAX_LENGTH}
              placeholder={DEFAULT_GREETING[language]}
              value={local.greeting_text ?? ''}
              onChange={(e) => setLocal((s) => ({ ...s, greeting_text: e.target.value }))}
              onBlur={(e) => save({ greeting_text: e.target.value })}
            />
          </SettingRow>
        )}
        {phase11 && (
          <SettingRow label={t('settings.greetingPreviewLabel')} fullWidth>
            <p className="rounded-xl bg-gray-50 px-3.5 py-2.5 text-[13px] leading-snug text-gray-800">»{preview}«</p>
            <p className="mt-1.5 text-xs text-gray-400">{t('settings.greetingPreviewHint')}</p>
          </SettingRow>
        )}
      </SettingsSection>

      {RECORDING_AVAILABLE && (
      <SettingsSection title={t('settings.recordingTitle')} description={t('settings.recordingDesc')}>
        <SettingRow label={t('settings.recordingLabel')}>
          <div className="flex justify-end sm:justify-start">
            <Switch
              checked={announce}
              onChange={(checked) => {
                setLocal((s) => ({ ...s, announce_recording: checked }));
                save({ announce_recording: checked });
              }}
              variant="brand"
            />
          </div>
        </SettingRow>
        {announce ? (
          <SettingRow label={t('settings.recordingTextLabel')} fullWidth>
            <Textarea
              rows={2}
              maxLength={GREETING_MAX_LENGTH}
              placeholder={DEFAULT_RECORDING_NOTICE[language]}
              value={local.recording_notice_text ?? ''}
              onChange={(e) => setLocal((s) => ({ ...s, recording_notice_text: e.target.value }))}
              onBlur={(e) => save({ recording_notice_text: e.target.value })}
            />
          </SettingRow>
        ) : (
          <p className="flex items-start gap-2 px-4 py-3 text-[13px] text-amber-700">
            <Warning className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" weight="regular" />
            {t('settings.recordingOffWarning')}
          </p>
        )}
      </SettingsSection>
      )}

      {phase7 && (
        <>
          <SettingsSection title={t('settings.instructionsTitle')} description={t('settings.instructionsDesc')}>
            <SettingRow label={t('settings.instructionsLabel')} fullWidth>
              <Textarea
                rows={6}
                maxLength={INSTRUCTIONS_MAX_LENGTH}
                placeholder={t('settings.instructionsPlaceholder')}
                value={local.instructions ?? ''}
                onChange={(e) => setLocal((s) => ({ ...s, instructions: e.target.value }))}
                onBlur={(e) => save({ instructions: e.target.value })}
              />
              <p className="tnum mt-1.5 text-right text-xs text-gray-400">
                {(local.instructions ?? '').length} / {INSTRUCTIONS_MAX_LENGTH}
              </p>
              <div className="mt-3 space-y-3 rounded-xl border border-gray-100 bg-gray-50 p-3">
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    placeholder={t('settings.instructionsSuggestUrlPlaceholder')}
                    value={suggestUrl}
                    onChange={(e) => setSuggestUrl(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={suggestFromWebsite}
                    disabled={suggesting}
                    className="inline-flex shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-white px-3.5 py-2 text-[13px] font-medium text-gray-900 transition-colors hover:bg-gray-50 disabled:opacity-50"
                  >
                    {suggesting ? t('settings.instructionsSuggestLoading') : t('settings.instructionsSuggestButton')}
                  </button>
                </div>
                {suggestError && (
                  <p className="text-xs text-red-600">
                    {t(`settings.instructionsSuggestError.${SUGGEST_ERRORS.includes(suggestError) ? suggestError : 'generic'}` as never)}
                  </p>
                )}
                {suggestion && (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-gray-600">{t('settings.instructionsSuggestTitle')}</p>
                    <p className="whitespace-pre-wrap rounded-lg border border-gray-200 bg-white p-3 text-[13px] text-gray-800">
                      {suggestion}
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={insertSuggestion}
                        className="rounded-xl bg-gray-900 px-3.5 py-1.5 text-[13px] font-medium text-white hover:bg-gray-800"
                      >
                        {t('settings.instructionsSuggestInsert')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSuggestion(null)}
                        className="rounded-xl border border-gray-200 bg-white px-3.5 py-1.5 text-[13px] font-medium text-gray-700 hover:bg-gray-50"
                      >
                        {t('settings.instructionsSuggestDiscard')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </SettingRow>
          </SettingsSection>

          {phase11 && (
            <SettingsSection title={t('settings.beforeBookingTitle')} description={t('settings.beforeBookingDesc')}>
              <SettingRow label={t('settings.questionsLabel')} description={t('settings.questionsDesc')} fullWidth>
                <BookingItemsEditor
                  items={local.booking_questions ?? []}
                  services={services}
                  placeholder={t('settings.questionsPlaceholder')}
                  addLabel={t('settings.questionsAdd')}
                  onChange={(items) => setLocal((s) => ({ ...s, booking_questions: items }))}
                  onSave={(items) => saveItems('booking_questions', items)}
                />
              </SettingRow>
              <SettingRow label={t('settings.adviceLabel')} description={t('settings.adviceDesc')} fullWidth>
                <BookingItemsEditor
                  items={local.booking_advice ?? []}
                  services={services}
                  placeholder={t('settings.advicePlaceholder')}
                  addLabel={t('settings.adviceAdd')}
                  onChange={(items) => setLocal((s) => ({ ...s, booking_advice: items }))}
                  onSave={(items) => saveItems('booking_advice', items)}
                />
              </SettingRow>
            </SettingsSection>
          )}

          <SettingsSection title={t('settings.transferTitle')} description={t('settings.transferDesc')}>
            <SettingRow label={t('settings.transferLabel')}>
              <div className="flex justify-end sm:justify-start">
                <Switch
                  checked={local.transfer_enabled ?? false}
                  onChange={(checked) => {
                    setLocal((s) => ({ ...s, transfer_enabled: checked }));
                    save({ transfer_enabled: checked });
                  }}
                  variant="brand"
                />
              </div>
            </SettingRow>
            {local.transfer_enabled && (
              <SettingRow
                label={t('settings.transferNumberLabel')}
                description={t('settings.transferNumberDesc')}
                error={
                  transferError
                    ? t('settings.transferNumberInvalid')
                    : !local.transfer_number
                      ? t('settings.transferNumberMissing')
                      : undefined
                }
              >
                <Input
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  placeholder={phonePlaceholder(countryCode)}
                  error={transferError}
                  value={local.transfer_number ?? ''}
                  onChange={(e) => {
                    setTransferError(false);
                    setLocal((s) => ({ ...s, transfer_number: e.target.value }));
                  }}
                  onBlur={(e) => saveTransferNumber(e.target.value)}
                />
              </SettingRow>
            )}
          </SettingsSection>

          <SettingsSection title={t('settings.confirmationTitle')}>
            <SettingRow label={t('settings.smsConfirmationLabel')} description={t('settings.smsConfirmationDesc')}>
              <div className="flex justify-end sm:justify-start">
                <Switch
                  checked={local.sms_confirmation ?? true}
                  onChange={(checked) => {
                    setLocal((s) => ({ ...s, sms_confirmation: checked }));
                    save({ sms_confirmation: checked });
                  }}
                  variant="brand"
                />
              </div>
            </SettingRow>
          </SettingsSection>

          {phase10 && (
            <SettingsSection title={t('settings.ownerAlertTitle')} description={t('settings.ownerAlertDesc')}>
              <SettingRow label={t('settings.ownerAlertLabel')}>
                <div className="flex justify-end sm:justify-start">
                  <Switch
                    checked={local.owner_alert_sms ?? true}
                    onChange={(checked) => {
                      setLocal((s) => ({ ...s, owner_alert_sms: checked }));
                      save({ owner_alert_sms: checked });
                    }}
                    variant="brand"
                  />
                </div>
              </SettingRow>
              {(local.owner_alert_sms ?? true) && (
                <SettingRow
                  label={t('settings.ownerAlertPhoneLabel')}
                  description={t('settings.ownerAlertPhoneDesc')}
                  error={alertPhoneError ? t('settings.transferNumberInvalid') : undefined}
                >
                  <Input
                    type="tel"
                    inputMode="tel"
                    autoComplete="off"
                    placeholder={phonePlaceholder(countryCode)}
                    error={alertPhoneError}
                    value={local.owner_alert_phone ?? ''}
                    onChange={(e) => {
                      setAlertPhoneError(false);
                      setLocal((s) => ({ ...s, owner_alert_phone: e.target.value }));
                    }}
                    onBlur={(e) => saveAlertPhone(e.target.value)}
                  />
                </SettingRow>
              )}
            </SettingsSection>
          )}
        </>
      )}
    </div>
  );
}

/** A list of short texts, each for every service or for chosen ones. */
function BookingItemsEditor({
  items,
  services,
  placeholder,
  addLabel,
  onChange,
  onSave,
}: {
  items: BookingItem[];
  services: Storitev[];
  placeholder: string;
  addLabel: string;
  onChange: (items: BookingItem[]) => void;
  onSave: (items: BookingItem[]) => void;
}) {
  const t = useTranslations('receptionist.settings');
  const [openScope, setOpenScope] = useState<number | null>(null);
  const update = (index: number, patch: Partial<BookingItem>) =>
    items.map((item, i) => (i === index ? { ...item, ...patch } : item));
  const serviceName = (id: string) => services.find((svc) => svc.id === id)?.naziv;

  return (
    <div className="space-y-2.5">
      {items.map((item, index) => {
        const chosen = item.service_ids.map(serviceName).filter(Boolean);
        return (
          <div key={index} className="rounded-xl border border-gray-100 bg-gray-50/60 p-3">
            <div className="flex items-start gap-2">
              <Input
                maxLength={BOOKING_ITEM_MAX_LENGTH}
                placeholder={placeholder}
                value={item.text}
                onChange={(e) => onChange(update(index, { text: e.target.value }))}
                onBlur={() => onSave(items)}
              />
              <button
                type="button"
                aria-label={t('itemRemove')}
                onClick={() => onSave(items.filter((_, i) => i !== index))}
                className="mt-0.5 flex-shrink-0 rounded-lg p-1.5 text-gray-400 transition-colors hover:bg-gray-100 hover:text-red-600"
              >
                <Trash className="h-4 w-4" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setOpenScope(openScope === index ? null : index)}
              className="mt-2 inline-flex items-center gap-1 text-[13px] text-gray-500 hover:text-gray-900"
            >
              {item.service_ids.length === 0
                ? t('itemAllServices')
                : t('itemSomeServices', { names: chosen.join(', ') || '—' })}
              {openScope === index ? <CaretUp className="h-3.5 w-3.5" /> : <CaretDown className="h-3.5 w-3.5" />}
            </button>
            {openScope === index && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <ScopeChip
                  active={item.service_ids.length === 0}
                  label={t('itemAllServicesChip')}
                  onClick={() => onSave(update(index, { service_ids: [] }))}
                />
                {services.map((svc) => {
                  const active = item.service_ids.includes(svc.id);
                  return (
                    <ScopeChip
                      key={svc.id}
                      active={active}
                      label={svc.naziv}
                      onClick={() =>
                        onSave(update(index, {
                          service_ids: active
                            ? item.service_ids.filter((id) => id !== svc.id)
                            : [...item.service_ids, svc.id],
                        }))
                      }
                    />
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
      {items.length < BOOKING_ITEMS_MAX && (
        <button
          type="button"
          onClick={() => {
            onChange([...items, { text: '', service_ids: [] }]);
            setOpenScope(null);
          }}
          className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3.5 py-1.5 text-[13px] font-medium text-gray-900 transition-colors hover:bg-gray-50"
        >
          <Plus className="h-3.5 w-3.5" />
          {addLabel}
        </button>
      )}
    </div>
  );
}

function ScopeChip({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors ${
        active
          ? 'border-[#6D5EF7] bg-[#6D5EF7]/10 text-[#4B3FD1]'
          : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
      }`}
    >
      {label}
    </button>
  );
}

// ─── Call log tab ───────────────────────────────────────────────────────────

interface TranscriptMessage {
  role: 'assistant' | 'user' | string;
  text: string;
  ts: string;
}

export interface ReceptionistCall {
  id: string;
  started_at: string;
  ended_at: string | null;
  duration_sec: number | null;
  billed_credits: number | null;
  outcome: string;
  transcript: TranscriptMessage[] | null;
  created_termin_id: string | null;
  /** Worker's short summary after hang-up (phase 7). */
  summary?: string | null;
  /** Message the caller left for the business. */
  message?: string | null;
  callback_requested?: boolean | null;
  caller_phone?: string | null;
}

const OUTCOMES = ['booked', 'info_only', 'message_taken', 'transferred', 'abandoned', 'no_credits'];

const OUTCOME_COLORS: Record<string, string> = {
  booked: 'bg-emerald-50 text-emerald-700',
  info_only: 'bg-blue-50 text-blue-700',
  message_taken: 'bg-amber-50 text-amber-700',
  transferred: 'bg-violet-50 text-violet-700',
  abandoned: 'bg-gray-100 text-gray-600',
  no_credits: 'bg-red-50 text-red-700',
};

/** Date and time in the company's time zone, written the reader's way. */
function useFormatDateTime() {
  const locale = useLocale();
  const { timezone } = useCompanyRegion();
  return useCallback(
    (iso: string) =>
      new Date(iso).toLocaleString(intlLocale(locale), {
        timeZone: timezone,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [locale, timezone]
  );
}

function formatCredits(value: number, locale: string): string {
  return value.toLocaleString(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Prepis kot v Sporočilih: asistentka levo v sivem, klicatelj desno. */
function CallTranscript({ messages }: { messages: TranscriptMessage[] }) {
  const t = useTranslations('receptionist.calls');
  if (messages.length === 0) {
    return <p className="text-xs text-gray-400 italic">{t('noTranscript')}</p>;
  }
  return (
    <div className="space-y-1.5">
      {messages.map((m, i) => (
        <div
          key={i}
          className={`flex ${m.role === 'assistant' ? 'justify-start' : 'justify-end'}`}
        >
          <div
            className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm leading-snug ${
              m.role === 'assistant'
                ? 'rounded-bl-md bg-gray-100 text-gray-900'
                : 'rounded-br-md bg-[#6D5EF7]/10 text-gray-900'
            }`}
          >
            {m.text}
          </div>
        </div>
      ))}
    </div>
  );
}

function CallRow({ call }: { call: ReceptionistCall }) {
  const t = useTranslations('receptionist.calls');
  const locale = useLocale();
  const { countryCode } = useCompanyRegion();
  const formatDateTime = useFormatDateTime();
  const [expanded, setExpanded] = useState(false);
  const outcomeLabel = OUTCOMES.includes(call.outcome) ? t(`outcome.${call.outcome}`) : call.outcome;
  const outcomeColor = OUTCOME_COLORS[call.outcome] ?? 'bg-gray-100 text-gray-600';
  const hasTranscript = (call.transcript?.length ?? 0) > 0;

  const duration = (() => {
    const sec = call.duration_sec;
    if (!sec && sec !== 0) return '—';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? t('durationMinSec', { m, s }) : t('durationSec', { s });
  })();

  return (
    <div>
      <div className="flex items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tnum text-sm font-medium text-gray-900">{formatDateTime(call.started_at)}</span>
            <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${outcomeColor}`}>
              {outcomeLabel}
            </span>
            {call.callback_requested && (
              <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
                <PhoneCall className="h-3 w-3" weight="regular" />
                {t('callbackRequested')}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px] text-gray-500">
            <span className="tnum">{duration}</span>
            <span className="text-gray-300">·</span>
            <span className="tnum">{t('credits', { amount: formatCredits(call.billed_credits ?? 0, locale) })}</span>
            {call.caller_phone && (
              <>
                <span className="text-gray-300">·</span>
                <a href={`tel:${call.caller_phone}`} className="tnum text-gray-700 hover:text-gray-900 hover:underline">
                  {formatPhone(call.caller_phone, countryCode)}
                </a>
              </>
            )}
            {call.created_termin_id && (
              <>
                <span className="text-gray-300">·</span>
                <span className="inline-flex items-center gap-1 text-emerald-700">
                  <CalendarCheck className="h-3.5 w-3.5" weight="regular" />
                  {t('appointment', { id: call.created_termin_id.slice(0, 8) })}
                </span>
              </>
            )}
          </div>
        </div>

        {hasTranscript && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex flex-shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[13px] font-medium text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900"
          >
            {expanded ? t('collapse') : t('transcript')}
            {expanded ? <CaretUp className="h-3.5 w-3.5" /> : <CaretDown className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>

      {(call.summary || call.message) && (
        <div className="-mt-1 space-y-1.5 px-4 pb-3">
          {call.summary && <p className="text-[13px] leading-snug text-gray-600">{call.summary}</p>}
          {call.message && (
            <p className="rounded-[10px] bg-amber-50/70 px-3 py-2 text-[13px] leading-snug text-gray-900">
              <span className="font-medium text-amber-800">{t('messageLabel')}: </span>
              {call.message}
            </p>
          )}
        </div>
      )}

      {expanded && hasTranscript && (
        <div className="px-4 pb-4 pt-1">
          <CallTranscript messages={call.transcript!} />
        </div>
      )}
    </div>
  );
}

const pagerButton =
  'inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3.5 py-1.5 text-[13px] font-medium text-gray-900 transition-colors hover:bg-gray-50 active:bg-gray-100 disabled:pointer-events-none disabled:opacity-40';

export function DnevnikTab() {
  const t = useTranslations('receptionist.calls');
  const [calls, setCalls] = useState<ReceptionistCall[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(false);
  const pageSize = 20;

  const load = useCallback(async (p: number) => {
    setIsLoading(true);
    setError(false);
    try {
      const res = await fetch(`/api/receptionistplus/calls?page=${p}`);
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? 'load_failed');
      setCalls(data.calls);
      setTotalCount(data.totalCount);
    } catch (e) {
      console.error('[ReceptionistPlus] load calls error:', e);
      setError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load(page);
  }, [load, page]);

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  if (isLoading && calls.length === 0) {
    return <LoadingState />;
  }

  if (error && calls.length === 0) {
    return <ErrorState message={t('loadError')} />;
  }

  if (calls.length === 0) {
    return (
      <div className="rounded-xl border border-gray-100 bg-white px-6 py-14 text-center">
        <Phone className="mx-auto mb-3 h-8 w-8 text-gray-300" weight="regular" />
        <p className="text-sm font-medium text-gray-900">{t('empty')}</p>
        <p className="mt-1 text-[13px] text-gray-500">{t('emptyHint')}</p>
      </div>
    );
  }

  return (
    <div>
      <div className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-100 bg-white">
        {calls.map((call) => (
          <CallRow key={call.id} call={call} />
        ))}
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-between gap-4 pt-4">
          <button
            type="button"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0}
            className={pagerButton}
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            {t('prev')}
          </button>
          <span className="tnum text-[13px] text-gray-500">
            {t('pageOf', { page: page + 1, total: totalPages })}
          </span>
          <button
            type="button"
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            disabled={page >= totalPages - 1}
            className={pagerButton}
          >
            {t('next')}
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Credits tab ────────────────────────────────────────────────────────────

export interface CreditTransaction {
  id: string;
  delta_credits: number;
  balance_after: number | null;
  type: string;
  note: string | null;
  created_at: string;
}

// Keep in sync with lib/receptionistPlusStripe.ts and the Stripe prices (EUR).
// The same amount is charged monthly (package) or once (top-up).
const PACKS: { key: 'zagon' | 'standard' | 'profi'; credits: number; priceEur: number }[] = [
  { key: 'zagon', credits: 100, priceEur: 15 },
  { key: 'standard', credits: 300, priceEur: 39 },
  { key: 'profi', credits: 750, priceEur: 89 },
];

const TX_TYPES = ['purchase', 'subscription', 'deduction', 'trial_grant', 'adjustment'];

type PackKey = (typeof PACKS)[number]['key'];

export interface ReceptionistSubscription {
  pack: PackKey;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

const ACTIVE_STATUSES = ['active', 'trialing', 'past_due'];

export function KreditiTab() {
  const t = useTranslations('receptionist.credits');
  const tRoot = useTranslations('receptionist');
  const locale = useLocale();
  const formatDateTime = useFormatDateTime();
  const { companyUuid } = useCompany();
  const [balance, setBalance] = useState<number | null>(null);
  const [transactions, setTransactions] = useState<CreditTransaction[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(false);
  const [buyingPack, setBuyingPack] = useState<string | null>(null);
  const [subscription, setSubscription] = useState<ReceptionistSubscription | null>(null);
  const [openingPortal, setOpeningPortal] = useState(false);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(false);
    try {
      const res = await fetch('/api/receptionistplus/credits');
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? 'load_failed');
      setBalance(data.balance);
      setTransactions(data.transactions);
      setSubscription(data.subscription ?? null);
    } catch (e) {
      console.error('[ReceptionistPlus] load credits error:', e);
      setError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const buy = useCallback(async (pack: PackKey, kind: 'monthly' | 'topup') => {
    if (!companyUuid) return;
    setBuyingPack(`${kind}:${pack}`);
    try {
      const res = await fetch('/api/receptionistplus/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company_id: companyUuid, pack, kind, locale }),
      });
      const data = await res.json();
      if (data.error === 'already_subscribed') {
        toast.error(t('alreadySubscribed'));
        setBuyingPack(null);
        load();
        return;
      }
      if (!data.ok || !data.checkout_url) throw new Error(data.error ?? 'checkout_failed');
      window.location.href = data.checkout_url;
    } catch (e) {
      console.error('[ReceptionistPlus] checkout error:', e);
      toast.error(t('checkoutError'));
      setBuyingPack(null);
    }
  }, [companyUuid, locale, t, load]);

  const openPortal = useCallback(async () => {
    setOpeningPortal(true);
    try {
      const res = await fetch('/api/receptionistplus/portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale }),
      });
      const data = await res.json();
      if (!data.ok || !data.url) throw new Error(data.error ?? 'portal_failed');
      window.location.href = data.url;
    } catch (e) {
      console.error('[ReceptionistPlus] portal error:', e);
      toast.error(t('portalError'));
      setOpeningPortal(false);
    }
  }, [locale, t]);

  const hasMonthly = !!subscription && ACTIVE_STATUSES.includes(subscription.status);
  const periodEnd = subscription?.current_period_end
    ? new Intl.DateTimeFormat(intlLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' }).format(
        new Date(subscription.current_period_end)
      )
    : null;
  const subscriptionStatus = !subscription
    ? null
    : subscription.status === 'past_due'
      ? t('subscription.pastDue')
      : subscription.cancel_at_period_end
        ? t('subscription.endsOn', { date: periodEnd ?? '' })
        : periodEnd
          ? t('subscription.renewsOn', { date: periodEnd })
          : null;

  const transactionLabel = (tx: CreditTransaction) => {
    const amount = Math.abs(tx.delta_credits).toFixed(2).replace(/\.00$/, '');
    const sign = tx.delta_credits >= 0 ? '+' : '-';
    return TX_TYPES.includes(tx.type)
      ? t(`tx.${tx.type}`, { sign, amount })
      : t('tx.other', { type: tx.type, sign, amount });
  };

  if (isLoading) {
    return <LoadingState />;
  }

  if (error) {
    return <ErrorState message={t('loadError')} />;
  }

  return (
    <div>
      {/* Stanje — velika številka kot v Applovi Denarnici, brez barvne podlage */}
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        className="mb-7 rounded-xl border border-gray-100 bg-white px-5 py-5"
      >
        <p className="text-[13px] font-medium text-gray-500">{t('balance')}</p>
        <p className="tnum mt-1 text-4xl font-semibold tracking-tight text-gray-900">
          {formatCredits(balance ?? 0, locale)}
          <span className="ml-2 text-lg font-medium text-gray-400">{tRoot('settings.creditsSuffix')}</span>
        </p>
      </motion.div>

      {hasMonthly && subscription ? (
        <>
          {/* Current monthly package */}
          <SettingsSection title={t('subscription.title')}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-semibold text-gray-900">
                  {t(`packs.${subscription.pack}`)}
                  <span className="tnum ml-2 font-normal text-gray-500">
                    {t('perMonth', { amount: PACKS.find((p) => p.key === subscription.pack)?.credits ?? 0 })}
                  </span>
                </p>
                {subscriptionStatus && (
                  <p
                    className={`text-[13px] ${subscription.status === 'past_due' ? 'text-red-600' : 'text-gray-500'}`}
                  >
                    {subscriptionStatus}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={openPortal}
                disabled={openingPortal}
                className="rounded-[10px] border border-gray-200 px-4 py-2 text-sm font-medium text-gray-900 transition-colors hover:bg-gray-50 disabled:opacity-50"
              >
                {openingPortal ? t('loading') : t('subscription.manage')}
              </button>
            </div>
          </SettingsSection>

          {/* One-off top-up for a month with more calls */}
          <SettingsSection title={t('topupTitle')}>
            <p className="-mt-1 mb-3 text-[13px] text-gray-500">{t('topupNote')}</p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {PACKS.map((pack) => (
                <button
                  key={pack.key}
                  type="button"
                  onClick={() => buy(pack.key, 'topup')}
                  disabled={!companyUuid || buyingPack !== null}
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-gray-200 px-4 py-3 text-left transition-colors hover:border-[#6D5EF7] hover:bg-[#6D5EF7]/5 disabled:opacity-50 sm:flex-col sm:items-start sm:gap-0.5"
                >
                  <span className="tnum block text-sm font-semibold text-gray-900">
                    {t('amount', { amount: pack.credits })}
                  </span>
                  <span className="tnum text-sm font-semibold text-gray-900 sm:mt-1.5">
                    {buyingPack === `topup:${pack.key}` ? t('loading') : formatMoney(pack.priceEur, locale, { whole: true })}
                  </span>
                </button>
              ))}
            </div>
          </SettingsSection>
        </>
      ) : (
        /* Monthly packages */
        <SettingsSection title={t('monthlyTitle')}>
          <p className="-mt-1 mb-3 text-[13px] text-gray-500">{t('monthlyNote')}</p>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {PACKS.map((pack) => (
              <button
                key={pack.key}
                type="button"
                onClick={() => buy(pack.key, 'monthly')}
                disabled={!companyUuid || buyingPack !== null}
                className="flex items-center justify-between gap-3 rounded-[10px] border border-gray-200 px-4 py-3 text-left transition-colors hover:border-[#6D5EF7] hover:bg-[#6D5EF7]/5 disabled:opacity-50 sm:flex-col sm:items-start sm:gap-0.5"
              >
                <span>
                  <span className="block text-sm font-semibold text-gray-900">{t(`packs.${pack.key}`)}</span>
                  <span className="tnum block text-[13px] text-gray-500">{t('perMonth', { amount: pack.credits })}</span>
                </span>
                <span className="tnum text-sm font-semibold text-gray-900 sm:mt-1.5">
                  {buyingPack === `monthly:${pack.key}`
                    ? t('loading')
                    : t('pricePerMonth', { price: formatMoney(pack.priceEur, locale, { whole: true }) })}
                </span>
              </button>
            ))}
          </div>
        </SettingsSection>
      )}

      {/* Recent transactions */}
      <SettingsSection title={t('transactionsTitle')}>
        {transactions.length === 0 ? (
          <p className="text-sm text-gray-400">{t('noTransactions')}</p>
        ) : (
          <div className="-my-4 divide-y divide-gray-100">
            {transactions.map((tx) => (
              <div key={tx.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm text-gray-900">{transactionLabel(tx)}</p>
                  <p className="tnum text-[13px] text-gray-500">{formatDateTime(tx.created_at)}</p>
                </div>
                <span className={`tnum text-sm font-medium ${tx.delta_credits >= 0 ? 'text-emerald-600' : 'text-gray-500'}`}>
                  {tx.delta_credits >= 0 ? '+' : ''}
                  {formatCredits(tx.delta_credits, locale)}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
    </div>
  );
}

// ─── Not-activated state ────────────────────────────────────────────────────
// Self-serve activation: creates the receptionist_settings row (if this is
// the company's first-ever activation, also seeds a 30-credit free trial).

export function NotActivated({ onActivated }: { onActivated: () => void }) {
  const t = useTranslations('receptionist.notActivated');
  const [activating, setActivating] = useState(false);

  const activate = useCallback(async () => {
    setActivating(true);
    try {
      const res = await fetch('/api/receptionistplus/activate', { method: 'POST' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? 'activation_failed');
      onActivated();
    } catch (e) {
      console.error('[ReceptionistPlus] activate error:', e);
      toast.error(t('error'));
    } finally {
      setActivating(false);
    }
  }, [onActivated, t]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="rounded-xl border border-gray-100 bg-white px-6 py-12 text-center"
    >
      <Phone className="mx-auto mb-3 h-9 w-9 text-gray-300" weight="regular" />
      <h2 className="mb-1 text-[17px] font-semibold text-gray-900">{t('title')}</h2>
      <p className="mx-auto mb-5 max-w-sm text-sm text-gray-500">{t('body')}</p>
      <button
        type="button"
        onClick={activate}
        disabled={activating}
        className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-violet-500 to-cyan-500 px-5 py-2.5 text-sm font-medium text-white shadow-sm transition-opacity hover:opacity-90 active:opacity-80 disabled:opacity-60"
      >
        {activating ? t('activating') : t('button')}
      </button>
    </motion.div>
  );
}
