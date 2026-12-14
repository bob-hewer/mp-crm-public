import { useQuery, useQueryClient } from '@tanstack/react-query'
import { IconAdjustments, IconLayoutSidebar, IconPlus, IconTable, IconTrash, IconUser } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { z } from 'zod'
import type { BrowserSession } from '../iam'
import { request, recordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { ControlPortalContext } from '../ui/control-portal'
import { initialShell, shellVariables } from '../ui/shell/shell-theme'
import { catalog, recordSchema, type CatalogItem } from './schema'
import { quiet, useLabels, useSessionCheck } from './runtime'
import { RecordList } from './RecordList'
import { Accounts } from './Accounts'
import { Personal } from './Personal'
import { Builder } from './Builder'
import { Card } from './Card'
import { Trash } from './Trash'

type Props = { session: BrowserSession; dark: boolean; admin: boolean }

// Keep all query data, mutations and open sockets inside the authenticated route.
export default function Workspace(props: Props) {
  const { session, dark, admin } = props
  const { object, section } = useParams()
  const navigate = useNavigate()
  const client = useQueryClient()
  const { i18n, t, action, problem } = useLabels(dark)
  const [collapsed, setCollapsed] = useState(() => matchMedia('(max-width: 720px)').matches)
  const [menu, setMenu] = useState(false)
  const portal = useRef<HTMLDivElement>(null)
  const { pathname } = useLocation()
  useEffect(() => setMenu(false), [pathname])
  useSessionCheck()
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'catalog', session.subjectId],
    queryFn: async ({ signal }) => catalog.parse(await request('records', { method: 'GET' }, signal)),
  })
  const items = result.data?.items ?? []
  const visible = items.filter(item => item.navigation)
  const current = items.find(item => item.object === object)
  const first = visible[0]
  if (!object && first && !result.error) return <Navigate replace to={'/crm/' + first.object} />
  const nav = <nav aria-label={t('objects')} className="flex h-full w-56 flex-col gap-1 border-e border-divider bg-surface p-2">
    <div className="flex items-center justify-between p-2 font-semibold">{i18n._('app.name')}
      <ButtonControl label={t('close')} iconOnly leading={<IconLayoutSidebar />} appearance={action}
        onClick={() => { setCollapsed(true); setMenu(false) }} /></div>
    <Personal dark={dark} csrfToken={session.csrfToken} />
    <div className="min-h-0 flex-1 overflow-y-auto">
      {visible.map(item => <Link key={item.object} to={'/crm/' + item.object} onClick={() => setMenu(false)}
        aria-current={current === item ? 'page' : undefined}
        className="flex items-center gap-2 rounded-md p-2 text-sm hover:bg-elevated aria-[current=page]:bg-elevated aria-[current=page]:font-semibold">
        <IconTable className="size-icon-sm shrink-0" /><span className="truncate">{item.label || item.object}</span>
      </Link>)}
    </div>
    {admin && <Accounts dark={dark} csrfToken={session.csrfToken} />}
    {admin && <Link className="flex items-center gap-2 rounded-md p-2 text-sm hover:bg-elevated" to="/crm/settings" onClick={() => setMenu(false)}>
      <IconAdjustments className="size-icon-sm" />{t('builder')}</Link>}
    <Link to="/" className="flex items-center gap-2 rounded-md p-2 text-sm hover:bg-elevated"><IconUser className="size-icon-sm" />{t('profile')}</Link>
  </nav>

  return <FieldSet usage="admin" locale={i18n.locale}><ControlPortalContext.Provider value={portal}>
    <div style={shellVariables(initialShell, dark ? 'dark' : 'light').style} className="flex h-dvh min-w-0 bg-page text-content">
      {!collapsed ? <div className="shrink-0">{nav}</div> :
        <div className="shrink-0 bg-surface p-1">
          <ButtonControl label={t('objects')} iconOnly leading={<IconLayoutSidebar />} appearance={action}
            onClick={() => { if (matchMedia('(max-width: 720px)').matches) setMenu(!menu); else setCollapsed(false) }} />
          {menu && <div className="absolute inset-y-0 start-0 z-30 shadow-lg">{nav}</div>}
        </div>}
      <main data-testid="work-area" className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {result.isError ? <><Alert dark={dark} tone="error" title={problem(result.error)} />
          <ButtonControl label={t('reload')} appearance={action} onClick={() => void result.refetch()} /></> :
          !result.data ? <p role="status">{t('loading')}</p> :
          object === 'settings' && admin ? <div className="flex-1 overflow-auto p-3">
            <Builder key={section} dark={dark} csrfToken={session.csrfToken} object={section}
              onPublished={async key => {
                await client.invalidateQueries({ queryKey: ['crm'] })
                void navigate('/crm/' + key)
              }} /></div> :
          current ? <ObjectPage {...props} key={current.object + result.data.revision} item={current} /> :
          <p className="m-auto text-muted">{object || section ? t('denied') : t('noObjects')}</p>}
      </main>
      <div ref={portal} />
    </div>
  </ControlPortalContext.Provider></FieldSet>
}

function ObjectPage({ session, item, admin, dark }: Props & { item: CatalogItem }) {
  const { section, key } = useParams()
  const { object } = item
  const path = '/crm/' + object
  const navigate = useNavigate()
  const client = useQueryClient()
  const { t, action, primary, problem } = useLabels(dark)
  const { csrfToken } = session
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const openingKey = useRef<string>(undefined)
  const data = useQuery({
    ...quiet, queryKey: ['crm', 'schema', session.subjectId, object],
    queryFn: async ({ signal }) => recordSchema.extend({ object: z.literal(object) }).parse(
      await request('records/' + object + '/schema', { method: 'GET' }, signal)),
  })
  async function create() {
    setFailed(false)
    setOpening(true)
    try {
      openingKey.current ??= crypto.randomUUID()
      const { id } = recordRow.pick({ id: true }).parse(await request('records/' + object + '/drafts',
        { method: 'POST', csrfToken, idempotencyKey: openingKey.current }))
      openingKey.current = undefined
      void navigate(path + '/draft/' + id)
    } catch { setFailed(true) } finally { setOpening(false) }
  }
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
    void client.invalidateQueries({ queryKey: ['crm'] })
  }
  if (data.isError) return <><Alert dark={dark} tone="error" title={problem(data.error)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={refresh} /></>
  if (!data.data) return <p role="status">{t('loading')}</p>
  const screen = { dark, csrfToken, schema: data.data }
  const trash = section === 'trash'
  const card = (section === 'record' || section === 'draft') && z.guid().safeParse(key).success
  if (section && !card && !trash) return <Navigate replace to={path} />
  return <>
    <div className="flex min-h-0 flex-1 flex-col" inert={card}>
    <header className="flex min-h-12 flex-wrap items-center gap-2 border-b border-divider bg-surface px-3 py-1">
      <h1 className="me-auto truncate font-semibold">{item.label || object}</h1>
      {admin && <ButtonControl label={t('builder')} appearance={action} iconOnly leading={<IconAdjustments />}
        onClick={() => void navigate('/crm/settings/' + object)} />}
      {trash ? <ButtonControl label={t('back')} appearance={action} onClick={() => void navigate(path)} /> :
        <><ButtonControl label={t('trash')} appearance={action} iconOnly leading={<IconTrash />}
          onClick={() => void navigate(path + '/trash')} />
        {item.actions.includes('create') && <ButtonControl label={t('new')} appearance={primary} leading={<IconPlus />}
          disabled={opening || card} onClick={() => void create()} />}</>}
    </header>
    {failed && <Alert dark={dark} tone="error" title={t('error')} />}
    {trash ? <Trash {...screen} /> : <RecordList {...screen} item={item} refresh={refresh}
      open={id => void navigate(path + '/record/' + id)} />}
    </div>
    {card && key && <Card key={section + key} {...screen} id={key} admin={admin} draft={section === 'draft'}
      refresh={refresh} onClose={() => void navigate(path, { replace: true })} />}
  </>
}
