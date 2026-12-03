import { useEffect, useRef, useState } from "react";
import { api } from "../team/client.js";
import { moneyUnits } from "../team/presentation.js";
import { errorMessage } from "./api.js";
import {
  Form,
  FormText,
  Modal,
  Submit,
  field,
  useResource,
} from "./primitives.js";

type Preset = {
  id: string;
  label: string;
  protocol: string;
  model: string;
  baseUrl: string;
  currency: string;
  priceSource: string;
  credentialEnv?: string;
  hasExistingCredential?: boolean;
  maxInputTokens: number;
  maxOutputTokens: number;
};
type ModelStatus = { available: boolean; label: string; reason?: string };
const path = "personal/model-setup";
const guide = (
  <a href="/tutorial/02-configuration.html" target="_blank" rel="noreferrer">
    模型配置教程
  </a>
);

export function ModelSetupDialog({
  onClose,
  onRefresh,
}: {
  onClose: () => void;
  onRefresh: () => Promise<ModelStatus | undefined>;
}) {
  const [reload, setReload] = useState(0);
  const options = useResource<{ presets: Preset[] }>(path, reload);
  const [presetId, setPresetId] = useState("");
  const preset =
    options?.value?.presets.find((p) => p.id === presetId) ??
    options?.value?.presets[0];
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<ModelStatus>();
  const [waitExpired, setWaitExpired] = useState(false);
  const [check, setCheck] = useState(0);
  const refresh = useRef(onRefresh);
  useEffect(() => {
    refresh.current = onRefresh;
  }, [onRefresh]);
  useEffect(() => {
    if (!saved) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 45000;
    async function poll() {
      try {
        const current = await refresh.current();
        if (!active) return;
        if (current) {
          setStatus(current);
          return;
        }
      } catch {
        // The listener can briefly disappear while the local launcher applies the catalog.
      }
      if (!active) return;
      if (Date.now() >= deadline) setWaitExpired(true);
      else timer = setTimeout(() => void poll(), 900);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [saved, check]);

  return (
    <Modal
      title="配置模型"
      onClose={onClose}
      closeDisabled={saving || (saved && !status && !waitExpired)}
    >
      {saved ? (
        <>
          <p role="status">
            {status
              ? status.available
                ? `配置已保存，${status.label} 已可用于调查。`
                : `配置已保存，${status.label} 暂不可用。${status.reason ?? "请检查凭据和价格。"}`
              : waitExpired
                ? "配置已保存，工作台暂未读到新模型。请检查本机工作台服务，再重新读取。"
                : "配置已保存，正在等待本机工作台载入模型…"}
          </p>
          <div className="modal-actions">
            {waitExpired && !status && (
              <button
                className="soft-button"
                onClick={() => {
                  setWaitExpired(false);
                  setCheck((n) => n + 1);
                }}
              >
                重新读取模型
              </button>
            )}
            {(waitExpired || status) && (
              <button className="primary" onClick={onClose}>
                返回调查
              </button>
            )}
          </div>
        </>
      ) : options?.error || (options?.value && !preset) ? (
        <>
          <p role="alert" className="form-error">
            {options.error || "当前没有可配置的模型。"}
          </p>
          <div className="modal-actions">
            {guide}
            <button
              className="soft-button"
              onClick={() => setReload((n) => n + 1)}
            >
              重试
            </button>
          </div>
        </>
      ) : preset && options?.value ? (
        <>
          <p className="modal-intro">
            为此工作台设置第一个模型。保存后，点击「开始调查」才会发送问题并调用模型。
          </p>
          <label className="field">
            服务商
            <select
              value={preset.id}
              disabled={saving}
              onChange={(e) => setPresetId(e.target.value)}
            >
              {options.value.presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <PresetForm
            key={preset.id}
            preset={preset}
            onSaving={setSaving}
            onSaved={() => setSaved(true)}
          />
        </>
      ) : (
        <p role="status">正在读取可配置的服务商…</p>
      )}
    </Modal>
  );
}

function NumberField({
  name,
  label,
  initial,
  integer,
  min,
  required = true,
}: {
  name: string;
  label: string;
  initial?: number;
  integer?: boolean;
  min?: number;
  required?: boolean;
}) {
  return (
    <label className="field">
      {label}
      <input
        type="number"
        name={name}
        required={required}
        min={min ?? 0}
        step={integer ? "1" : "0.000001"}
        defaultValue={initial}
      />
    </label>
  );
}

const rates = {
  inputRate: "未缓存输入",
  outputRate: "输出",
  cacheReadRate: "缓存读取",
  cacheWriteRate: "缓存写入",
};

function PresetForm({
  preset,
  onSaving,
  onSaved,
}: {
  preset: Preset;
  onSaving: (value: boolean) => void;
  onSaved: () => void;
}) {
  const gateway = preset.id === "gateway";
  const autoPrice = preset.id === "deepseek";
  const [currency, setCurrency] = useState(preset.currency);
  const [envCredential, setEnvCredential] = useState(false);
  const [tiered, setTiered] = useState(preset.id === "qwen");
  const [tierCount, setTierCount] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  return (
    <Form
      onSubmit={async (data) => {
        const runAmount = field(data, "runAmount");
        const totalAmount = field(data, "totalAmount");
        if (BigInt(moneyUnits(runAmount)) > BigInt(moneyUnits(totalAmount)))
          throw Error("单次调查额度不能超过工作台总额度。");
        let price: unknown;
        if (!autoPrice) {
          const bands = Array.from(
            { length: tiered ? tierCount : 1 },
            (_, index) => {
              const prefix = `band-${index}-`;
              const hour = field(data, prefix + "cacheWrite1hRate");
              return {
                ...Object.fromEntries(
                  Object.keys(rates).map((name) => [
                    name,
                    moneyUnits(field(data, prefix + name)),
                  ]),
                ),
                ...(hour ? { cacheWrite1hRate: moneyUnits(hour) } : {}),
              };
            },
          );
          const inputTiers = tiered
            ? bands.map((band, index) => ({
                ...band,
                through: Number(data.get(`through-${index}`)),
              }))
            : undefined;
          if (
            inputTiers?.some(
              (row, i) => i > 0 && row.through <= inputTiers[i - 1].through,
            )
          )
            throw Error("每档输入上限须大于前一档。");
          price = {
            ...bands[0],
            ...(inputTiers ? { inputTiers } : {}),
            maxInputTokens: inputTiers
              ? inputTiers.at(-1)!.through
              : Number(data.get("maxInputTokens")),
            maxOutputTokens: Number(data.get("maxOutputTokens")),
            reasoningIncludedInOutput: true,
          };
        }
        const apiKey = field(data, "apiKey");
        onSaving(true);
        setSubmitting(true);
        try {
          const result = await api<{ saved: boolean }>(path, {
            preset: preset.id,
            model: field(data, "model"),
            totalAmount,
            runAmount,
            maxCalls: Number(data.get("maxCalls")),
            priceConfirmed: data.get("priceConfirmed") === "on",
            ...(price ? { price } : {}),
            ...(apiKey ? { apiKey } : {}),
            ...(gateway
              ? {
                  baseUrl: field(data, "baseUrl"),
                  protocol: field(data, "protocol"),
                  currency,
                  priceSource: field(data, "priceSource"),
                }
              : {}),
          });
          if (!result.saved) throw Error("工作台尚未确认保存配置。");
          onSaved();
        } catch (e) {
          if (apiKey && errorMessage(e).includes(apiKey)) {
            // eslint-disable-next-line preserve-caught-error -- never attach a secret-bearing response as a cause.
            throw Error("配置未获确认，请核对设置后重试。");
          }
          throw e;
        } finally {
          setSubmitting(false);
          onSaving(false);
        }
      }}
    >
      <section className="setup-section">
        <FormText
          label="模型 ID"
          name="model"
          initial={
            gateway && preset.model === "your-model-id" ? "" : preset.model
          }
          maxLength={160}
        />
        {gateway ? (
          <>
            <FormText
              label="接口地址"
              name="baseUrl"
              type="url"
              maxLength={1000}
            />
            <label className="field">
              接口协议
              <select name="protocol" defaultValue={preset.protocol}>
                <option value="chat-completions">Chat Completions</option>
                <option value="openai-responses">Responses API</option>
                <option value="anthropic-messages">Anthropic Messages</option>
              </select>
            </label>
          </>
        ) : (
          <p className="helper setup-endpoint">
            {preset.protocol} · {preset.baseUrl}
          </p>
        )}
        {preset.id === "claude-code" && (
          <p className="helper">工作台所在电脑需已安装 Claude Code。</p>
        )}
        {!gateway && preset.credentialEnv && preset.hasExistingCredential && (
          <label className="field">
            凭据来源
            <select
              value={envCredential ? "env" : "enter"}
              onChange={(e) => setEnvCredential(e.target.value === "env")}
            >
              <option value="enter">在本机填写 API Key</option>
              <option value="env">使用已配置的 {preset.credentialEnv}</option>
            </select>
          </label>
        )}
        {!envCredential && (
          <FormText
            label="API Key"
            name="apiKey"
            type="password"
            autoComplete="off"
            maxLength={8192}
          />
        )}
      </section>
      <section className="setup-section">
        <h3>模型价格</h3>
        {gateway ? (
          <>
            <FormText
              name="priceSource"
              label="价格来源网址"
              type="url"
              maxLength={1000}
            />
            <label className="field">
              计价币种
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
              >
                <option value="CNY">CNY · 人民币</option>
                <option value="USD">USD · 美元</option>
              </select>
            </label>
          </>
        ) : (
          <p className="helper">
            保存时核验{autoPrice ? "人民币分时单价" : "官方价格页面"}。{" "}
            <a href={preset.priceSource} target="_blank" rel="noreferrer">
              查看官方价格
            </a>
          </p>
        )}
        {!autoPrice && (
          <>
            <label className="field">
              计价方式
              <select
                value={tiered ? "tiered" : "flat"}
                onChange={(e) => setTiered(e.target.value === "tiered")}
              >
                <option value="flat">统一单价</option>
                <option value="tiered">按输入长度分档</option>
              </select>
            </label>
            <p className="helper">
              按每百万 tokens 填写 {currency}{" "}
              单价。缓存按普通输入计费时，填相应的输入单价。
            </p>
            {Array.from({ length: tiered ? tierCount : 1 }, (_, index) => (
              <fieldset className="form-fields setup-band" key={index}>
                {tiered && (
                  <>
                    <legend>第 {index + 1} 档</legend>
                    <NumberField
                      integer
                      name={`through-${index}`}
                      label="本档输入上限（含，tokens）"
                      min={1}
                    />
                  </>
                )}
                <div className="setup-grid">
                  {Object.entries(rates).map(([name, label]) => (
                    <NumberField
                      key={name}
                      name={`band-${index}-${name}`}
                      label={label}
                    />
                  ))}
                  <NumberField
                    name={`band-${index}-cacheWrite1hRate`}
                    label="一小时缓存写入（选填）"
                    required={false}
                  />
                </div>
              </fieldset>
            ))}
            {tiered && (
              <div className="action-group">
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setTierCount((n) => n + 1)}
                >
                  添加价格档位
                </button>
                {tierCount > 1 && (
                  <button
                    type="button"
                    className="soft-button"
                    onClick={() => setTierCount((n) => n - 1)}
                  >
                    移除最后一档
                  </button>
                )}
              </div>
            )}
            <div className="setup-grid">
              {!tiered && (
                <NumberField
                  integer
                  name="maxInputTokens"
                  label="最大输入 tokens"
                  min={1}
                  initial={preset.maxInputTokens}
                />
              )}
              <NumberField
                integer
                name="maxOutputTokens"
                label="最大输出 tokens"
                min={2048}
                initial={preset.maxOutputTokens}
              />
            </div>
          </>
        )}
      </section>
      <section className="setup-section">
        <h3>调用预算</h3>
        <div className="setup-grid">
          <NumberField
            name="totalAmount"
            label={`工作台总额度（${currency}）`}
            min={0.000001}
          />
          <NumberField
            name="runAmount"
            label={`单次调查额度（${currency}）`}
            min={0.000001}
          />
          <NumberField name="maxCalls" label="调用次数上限" integer min={1} />
        </div>
        <label className="opt-in setup-confirm">
          <input type="checkbox" name="priceConfirmed" required />
          <span>
            {autoPrice
              ? "我已核对价格来源并确认以上预算。"
              : "我已核对所填价格、推理计入输出的计费方式及以上预算。"}
          </span>
        </label>
      </section>
      <div className="modal-actions">
        {guide}
        <Submit>{submitting ? "正在保存…" : "保存配置"}</Submit>
      </div>
    </Form>
  );
}
