/**
 * client.js —— dsh-model-fallback-mini 的浏览器半边：设置页「模型兜底」面板。
 * 照 dsh-my-mem 的模式：window.__ModuleLoader__ 注册惰性工厂，
 * 槽位 = plugins.bundle.config（插件详情页）+ settings.plugins.tab + settings.section。
 * 数据走宿主 HTTP：GET/PUT /api/model-fallback-mini/{config,models}。
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-fallback-mini',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const CONFIG_URL = '/api/model-fallback-mini/config';
    const MODELS_URL = '/api/model-fallback-mini/models';

    const inputStyle = {
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: '6px',
      color: 'var(--dsw-alias-text-l1)',
      padding: '6px 8px',
      fontSize: '13px',
    };
    const buttonStyle = Object.assign({}, inputStyle, { cursor: 'pointer' });

    const Panel = function () {
      const [loading, setLoading] = React.useState(true);
      const [fallbacks, setFallbacks] = React.useState([]);
      const [groups, setGroups] = React.useState([]);
      const [pickProvider, setPickProvider] = React.useState('');
      const [pickModel, setPickModel] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [saved, setSaved] = React.useState(false);

      const load = React.useCallback(async function () {
        setLoading(true);
        setError(null);
        try {
          const [cfgRes, modelsRes] = await Promise.all([
            fetch(CONFIG_URL, { credentials: 'same-origin' }),
            fetch(MODELS_URL, { credentials: 'same-origin' }),
          ]);
          const cfg = await cfgRes.json();
          const models = await modelsRes.json();
          if (!cfgRes.ok) throw new Error(cfg.error || '读取配置失败');
          if (!modelsRes.ok) throw new Error(models.error || '读取模型清单失败');
          setFallbacks((cfg.fallbacks || []).map(f => ({ provider: f.provider, model: f.model })));
          setGroups(models.groups || []);
          setPickProvider(p => p || ((models.groups || [])[0]?.id ?? ''));
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(function () { load(); }, [load]);

      const availableModels = React.useMemo(
        function () {
          const g = groups.find(g => g.id === pickProvider);
          return g ? g.models : [];
        },
        [groups, pickProvider],
      );

      const addFallback = function () {
        setSaved(false);
        if (!pickProvider || !pickModel) { setError('请先选择 provider 与模型'); return; }
        if (fallbacks.length >= 3) { setError('最多 3 条兜底'); return; }
        if (fallbacks.some(f => f.provider === pickProvider && f.model === pickModel)) {
          setError('该路由已在兜底链里'); return;
        }
        setFallbacks(fallbacks.concat([{ provider: pickProvider, model: pickModel }]));
      };

      const removeFallback = function (idx) {
        setSaved(false);
        setFallbacks(fallbacks.filter((_, i) => i !== idx));
      };

      const save = async function () {
        setBusy(true);
        setError(null);
        setSaved(false);
        try {
          const res = await fetch(CONFIG_URL, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ fallbacks }),
          });
          const body = await res.json();
          if (!res.ok || !body.ok) throw new Error(body.error || '保存失败');
          setSaved(true);
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { maxWidth: '720px', padding: '4px 0' } },
        h('div', { style: { fontSize: '15px', fontWeight: 600, marginBottom: '4px' } }, '模型兜底'),
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '12px' } },
          '主模型额度用完 / 限流 / 鉴权失败 / 服务不可用时，同一轮内按顺序切换兜底模型（最多 3 条）。兜底建议配本地或免费模型。'),

        loading
          ? h('div', { style: { fontSize: '13px' } }, '读取中…')
          : h('div', null,
            h('div', { style: { marginBottom: '8px' } },
              fallbacks.length === 0
                ? h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' } }, '（当前未配置兜底——主模型挂了就照旧红）')
                : fallbacks.map((f, i) => h('div', {
                  key: f.provider + '/' + f.model,
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px',
                    border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px',
                    padding: '8px 12px', marginBottom: '6px', fontSize: '13px',
                    background: 'var(--dsw-alias-bg-layer-1)',
                  },
                },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' } }, `兜底 ${i + 1}`),
                  h('span', null, f.provider + ' / ' + f.model),
                  h('div', { style: { flex: '1 1 auto' } }),
                  h('button', {
                    style: Object.assign({}, buttonStyle, { fontSize: '12px' }),
                    disabled: busy,
                    onClick: () => removeFallback(i),
                  }, '移除'),
                )),
            ),

            h('div', {
              style: {
                display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap',
                border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '8px',
                padding: '10px 12px', marginBottom: '12px',
              },
            },
              h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, '添加：'),
              h('select', {
                style: inputStyle,
                value: pickProvider,
                disabled: busy || fallbacks.length >= 3,
                onChange: (e) => { setPickProvider(e.target.value); setPickModel(''); },
              },
                ...groups.map(g => h('option', { key: g.id, value: g.id },
                  g.name + (g.models.length === 0 ? '（无可用模型）' : ''))),
              ),
              h('select', {
                style: inputStyle,
                value: pickModel,
                disabled: busy || fallbacks.length >= 3 || availableModels.length === 0,
                onChange: (e) => setPickModel(e.target.value),
              },
                h('option', { value: '' }, availableModels.length === 0 ? '（该 provider 无模型）' : '选择模型…'),
                ...availableModels.map(m => h('option', { key: m.id, value: m.id }, m.name || m.id)),
              ),
              h('button', {
                style: buttonStyle,
                disabled: busy || fallbacks.length >= 3,
                onClick: addFallback,
              }, '＋ 添加'),
            ),

            error ? h('div', { style: { color: 'var(--dsw-alias-text-danger, #e06c60)', fontSize: '12px', marginBottom: '8px' } }, error) : null,
            saved ? h('div', { style: { color: 'var(--dsw-alias-text-success, #5cb87a)', fontSize: '12px', marginBottom: '8px' } },
              '已保存。插件将自动重启生效，无需手动重启 DSH。') : null,

            h('button', {
              style: Object.assign({}, buttonStyle, { opacity: busy ? 0.6 : 1 }),
              disabled: busy || loading,
              onClick: save,
            }, busy ? '保存中…' : '保存兜底配置'),
          ),
      );
    };

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots;
        const panel = function () { return h(Panel, { ctx: ctx }); };
        const disposers = [];
        // ① 插件详情页（Plugins → 已安装插件 → 模型兜底 → 配置）
        disposers.push(slots.inject('plugins.bundle.config', function () {
          return slots.register({ name: 'plugins.bundle.config', key: 'dsh-model-fallback-mini' }, panel);
        }));
        // ② 设置页「内置插件」分区里的页签（与 my-mem 同位置）
        disposers.push(slots.inject('settings.plugins.tab', function () {
          return slots.register({ name: 'settings.plugins.tab', id: 'model-fallback-mini', order: 22, label: '模型兜底' }, panel);
        }));
        // ③ 设置页独立分区
        disposers.push(slots.inject('settings.section', function () {
          return slots.register({ name: 'settings.section', id: 'model-fallback-mini', order: 27, label: '模型兜底' }, panel);
        }));
        return function () {
          disposers.forEach(function (d) { try { d(); } catch (e) { /* ignore */ } });
        };
      },
    };
  },
});