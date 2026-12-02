/**
 * dsh-lan-bridge — browser half.
 *
 * Registers the "LAN access" page in the Settings navigation and drives the
 * Host plugin's control API (`/lan-bridge/state` and `/lan-bridge/config`),
 * which reuses DSH's own Host/Origin fence and browser authentication. All
 * visible copy comes from the client locale service; styling uses the theme's
 * own alias tokens so the page follows light and dark themes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-lan-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale namespace owned by this plugin. */
    const NS = 'lanBridge'
    /** Control API prefix registered by the Host half. */
    const CONTROL = '/lan-bridge'

    const zh = {
      section: '局域网访问',
      intro: '把只监听 127.0.0.1 的 DSH Web 服务发布到局域网。插件自建监听器并反向代理，转发时代为完成令牌认证，局域网设备访问时无需携带 token。',
      enabled: '启用局域网访问',
      listenHost: '监听地址',
      listenPort: '监听端口',
      upstreamPort: '上游端口（0 表示自动）',
      upstream: '上游服务',
      save: '保存并应用',
      refresh: '刷新状态',
      saving: '保存中…',
      saved: '已保存，监听器正在按新参数重建',
      status: '状态',
      running: '监听中',
      stopped: '未启动',
      failed: '异常',
      addresses: '局域网访问地址',
      copy: '复制',
      copied: '已复制',
      emptyAddress: '暂无可用地址：请确认已启用，且端口未被占用。',
      warning: '注意：桌面版默认禁止浏览器访问，开启本开关会同时打开它的「浏览器访问」闸门，关闭本开关时再恢复关闭。局域网内任何设备都能以 owner 身份完整控制本 DSH（可执行命令、读写文件），令牌本身不会外泄，但访问入口不再有任何校验。',
      loading: '加载中…',
      loadFailed: '读取状态失败',
      hostHint: '0.0.0.0 表示所有网卡；也可以填某个具体网卡的 IP。',
    }

    const en = {
      section: 'LAN access',
      intro: 'Publishes the loopback-only DSH Web GUI on the LAN. The plugin owns a listener and reverse-proxies to the loopback origin, completing browser authentication on the way, so LAN devices never carry the token.',
      enabled: 'Enable LAN access',
      listenHost: 'Listen address',
      listenPort: 'Listen port',
      upstreamPort: 'Upstream port (0 = automatic)',
      upstream: 'Upstream service',
      save: 'Save and apply',
      refresh: 'Refresh',
      saving: 'Saving…',
      saved: 'Saved; the listener is rebinding with the new settings',
      status: 'Status',
      running: 'Listening',
      stopped: 'Stopped',
      failed: 'Error',
      addresses: 'LAN addresses',
      copy: 'Copy',
      copied: 'Copied',
      emptyAddress: 'No address yet: make sure it is enabled and the port is free.',
      warning: 'Warning: this Desktop build refuses ordinary browsers by default. Enabling this switch also opens its "browser access" gate, and disabling it closes that gate again. Once enabled, any device on the LAN has full owner control of this DSH (run commands, read and write files). The token itself never leaves the Host, but the entry point is no longer verified at all.',
      loading: 'Loading…',
      loadFailed: 'Could not read the status',
      hostHint: '0.0.0.0 means every interface; a specific interface IP also works.',
    }

    const surface = {
      display: 'flex',
      flexDirection: 'column',
      gap: 18,
      padding: '4px 2px 24px',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 13,
    }
    const card = {
      display: 'flex',
      flexDirection: 'column',
      gap: 14,
      padding: 16,
      borderRadius: 10,
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l1)',
    }
    const field = { display: 'flex', flexDirection: 'column', gap: 6 }
    const label = { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
    const input = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '7px 9px',
      borderRadius: 7,
      fontSize: 13,
      color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l1)',
      outline: 'none',
    }
    const hint = { fontSize: 11, color: 'var(--dsw-alias-state-idle-primary)' }
    const button = {
      padding: '7px 14px',
      borderRadius: 7,
      fontSize: 13,
      cursor: 'pointer',
      color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l2)',
    }
    const primary = { ...button, color: '#fff', background: 'var(--dsw-alias-brand-primary)', border: '1px solid var(--dsw-alias-brand-primary)' }
    const row = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }
    const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }

    /** One labelled form control. */
    function Field(props) {
      return h('div', { style: field },
        h('label', { style: label }, props.text),
        props.children,
        props.hint === undefined ? null : h('span', { style: hint }, props.hint))
    }

    /** The LAN access settings page. */
    function LanBridgePage() {
      const t = LanBridgePage.t
      const [state, setState] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const answer = await fetch(`${CONTROL}/state`, { cache: 'no-store' })
          if (!answer.ok) throw new Error(`HTTP ${String(answer.status)}`)
          const next = await answer.json()
          setState(next)
          setForm({
            enabled: next.enabled === true,
            listenHost: String(next.listenHost ?? '0.0.0.0'),
            listenPort: String(next.listenPort ?? 33208),
            upstreamPort: String(next.upstreamPort ?? 0),
          })
          setFailure(null)
        } catch (cause) {
          setFailure(`${t('loadFailed')}: ${String(cause.message ?? cause)}`)
        }
      }, [t])

      React.useEffect(() => { void load() }, [load])

      const save = React.useCallback(async () => {
        if (form === null) return
        setBusy(true)
        setNotice(null)
        setFailure(null)
        try {
          const answer = await fetch(`${CONTROL}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              enabled: form.enabled === true,
              listenHost: String(form.listenHost ?? '').trim(),
              listenPort: Number(form.listenPort),
              upstreamPort: Number(form.upstreamPort === '' ? 0 : form.upstreamPort),
            }),
          })
          const payload = await answer.json().catch(() => ({}))
          if (!answer.ok) throw new Error(payload.error ?? `HTTP ${String(answer.status)}`)
          setNotice(t('saved'))
          window.setTimeout(() => { void load() }, 900)
        } catch (cause) {
          setFailure(`${t('loadFailed')}: ${String(cause.message ?? cause)}`)
        } finally {
          setBusy(false)
        }
      }, [form, load, t])

      const copy = React.useCallback(async (text) => {
        try {
          await navigator.clipboard.writeText(text)
          setNotice(t('copied'))
          window.setTimeout(() => setNotice(null), 1500)
        } catch {
          // Clipboard access may be denied; the address stays selectable.
        }
      }, [t])

      if (state === null || form === null) {
        return h('div', { style: surface },
          h('div', { style: hint }, failure ?? t('loading')))
      }

      const badge = state.listening
        ? { text: t('running'), color: 'var(--dsw-alias-state-success-primary)' }
        : state.error === null
          ? { text: t('stopped'), color: 'var(--dsw-alias-state-idle-primary)' }
          : { text: t('failed'), color: 'var(--dsw-alias-state-error-primary)' }

      return h('div', { style: surface },
        h('div', { style: { fontSize: 14, fontWeight: 600 } }, t('section')),
        h('div', { style: hint }, t('intro')),
        h('div', { style: card },
          h('div', { style: row },
            h('input', {
              type: 'checkbox',
              checked: form.enabled === true,
              onChange: (event) => setForm({ ...form, enabled: event.target.checked }),
            }),
            h('span', null, t('enabled'))),
          h(Field, { text: t('listenHost'), hint: t('hostHint') },
            h('input', {
              style: input, type: 'text', value: form.listenHost, spellCheck: false,
              onChange: (event) => setForm({ ...form, listenHost: event.target.value }),
            })),
          h(Field, { text: t('listenPort') },
            h('input', {
              style: input, type: 'number', min: 1, max: 65535, value: form.listenPort,
              onChange: (event) => setForm({ ...form, listenPort: event.target.value }),
            })),
          h(Field, { text: t('upstreamPort') },
            h('input', {
              style: input, type: 'number', min: 0, max: 65535, value: form.upstreamPort,
              onChange: (event) => setForm({ ...form, upstreamPort: event.target.value }),
            })),

          h('div', { style: row },
            h('span', { style: label }, t('upstream')),
            h('span', { style: mono }, state.upstream ?? '-')),
          h('div', { style: row },
            h('button', { style: busy ? button : primary, disabled: busy, onClick: () => { void save() } },
              busy ? t('saving') : t('save')),
            h('button', { style: button, onClick: () => { void load() } }, t('refresh')),
            notice === null ? null : h('span', { style: { ...hint, color: 'var(--dsw-alias-state-success-primary)' } }, notice))),
        h('div', { style: card },
          h('div', { style: row },
            h('span', { style: label }, t('status')),
            h('span', { style: { color: badge.color } }, badge.text)),
          state.error === null ? null : h('div', { style: { ...mono, color: 'var(--dsw-alias-state-error-primary)' } }, state.error),
          failure === null ? null : h('div', { style: { ...mono, color: 'var(--dsw-alias-state-error-primary)' } }, failure),
          h('div', { style: label }, t('addresses')),
          state.addresses.length === 0
            ? h('div', { style: hint }, t('emptyAddress'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              state.addresses.map((address) => h('div', { key: address, style: row },
                h('code', { style: mono }, address),
                h('button', { style: button, onClick: () => { void copy(address) } }, t('copy')))))),
        h('div', {
          style: {
            padding: 12,
            borderRadius: 8,
            fontSize: 12,
            lineHeight: 1.6,
            color: 'var(--dsw-alias-state-warn-primary)',
            border: '1px solid var(--dsw-alias-state-warn-primary)',
          },
        }, t('warning')))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'lan-bridge: dictionaries')
        LanBridgePage.t = t
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'lan-bridge',
          order: 60,
          label: t('section'),
        }, LanBridgePage))
      },
    }
  },
})
