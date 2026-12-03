'use client';

import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { AuthContext, AuthUser } from '@/contexts/AuthContext';

type User = AuthUser;
type UserStatus = 'ativo' | 'pendente' | 'recusado';
type UserRow = Omit<User, 'status'> & { status: UserStatus; criado_em: string };
type Props = { children: ReactNode };

const API_BASE = process.env.NEXT_PUBLIC_API_URL ? `${process.env.NEXT_PUBLIC_API_URL}/api` : '/api';
// Deve coincidir com INATIVIDADE_SESSAO_SEGUNDOS no Worker.
const INATIVIDADE_MS = 10 * 60 * 1000;
const SENHA_MINIMA = 6;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...(init?.headers || {}), ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const responseText = await response.text();
  let data: { error?: string } = {};
  try {
    data = responseText ? JSON.parse(responseText) as { error?: string } : {};
  } catch {
    data.error = responseText.slice(0, 240);
  }
  if (!response.ok) {
    if (response.status === 401) {
      // Sessão encerrada no servidor (inatividade ou validade): volta ao login.
      window.dispatchEvent(new CustomEvent('wiserule:sessao-expirada'));
    }
    const erro = new Error(data.error || `Falha na solicitação (HTTP ${response.status}).`);
    (erro as Error & { status?: number }).status = response.status;
    throw erro;
  }
  return data as T;
}

function Marca() {
  return (
    <span className="auth-brand-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none"><path d="M2.5 4h7l11.5 16h-7L2.5 4Z" fill="currentColor" /><path d="M14.2 4h7.3l-6.1 8.8-3.8-5.3L14.2 4Z" fill="currentColor" opacity=".78" /></svg>
    </span>
  );
}

function rotuloStatus(status: UserStatus): string {
  return status === 'ativo' ? 'Ativo' : status === 'pendente' ? 'Aguardando ativação' : 'Desativado';
}

export default function AuthShell({ children }: Props) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [mode, setMode] = useState<'login' | 'bootstrap'>('login');
  const [bootstrapAvailable, setBootstrapAvailable] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [rows, setRows] = useState<UserRow[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Criação e edição de usuários (exclusivo de administradores).
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const appRef = useRef<HTMLDivElement>(null);

  // Mantém o conteúdo do app inerte enquanto o login estiver aberto, sem
  // disparar o aviso de atributo booleano do React (inert é aplicado via DOM).
  useEffect(() => {
    const app = appRef.current;
    if (!app) return;
    if (user) app.removeAttribute('inert');
    else app.setAttribute('inert', '');
  }, [user]);

  // Encerra a sessão local após 10 minutos sem interação do usuário.
  useEffect(() => {
    if (!user) return;
    const encerrar = () => {
      setUser(null);
      setAdminOpen(false);
      setMode('login');
      setError('Sua sessão foi encerrada após 10 minutos de inatividade. Entre novamente.');
    };
    let timer = window.setTimeout(encerrar, INATIVIDADE_MS);
    const reiniciar = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(encerrar, INATIVIDADE_MS);
    };
    const eventos: Array<keyof WindowEventMap> = ['mousemove', 'keydown', 'click', 'scroll', 'touchstart'];
    eventos.forEach((evento) => window.addEventListener(evento, reiniciar, { passive: true }));
    return () => {
      window.clearTimeout(timer);
      eventos.forEach((evento) => window.removeEventListener(evento, reiniciar));
    };
  }, [user]);

  const checkSession = useCallback(async () => {
    try {
      const data = await request<{ usuario: User | null }>('/auth/sessao');
      setUser(data.usuario);
    } catch (cause) {
      // 401 significa sessão inexistente/expirada: a API está acessível, apenas
      // não há login. Qualquer outra falha também leva à tela de login; o erro
      // aparece de forma objetiva quando o usuário tentar entrar.
      setUser(null);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkSession();
    void request<{ inicializacaoDisponivel: boolean }>('/auth/configuracao')
      .then((data) => { setBootstrapAvailable(data.inicializacaoDisponivel); })
      .catch(() => { setBootstrapAvailable(false); });
  }, [checkSession]);

  // Qualquer resposta 401 da API encerra a sessão local e exibe o login.
  useEffect(() => {
    const encerrar = () => {
      setUser(null);
      setAdminOpen(false);
      setMode('login');
      setError('Sua sessão expirou por inatividade. Entre novamente.');
    };
    window.addEventListener('wiserule:sessao-expirada', encerrar);
    return () => window.removeEventListener('wiserule:sessao-expirada', encerrar);
  }, []);

  const carregarUsuarios = async () => {
    setLoadingUsers(true);
    setError('');
    try {
      const data = await request<{ usuarios: UserRow[] }>('/usuarios');
      setRows(data.usuarios);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível carregar usuários.');
    } finally {
      setLoadingUsers(false);
    }
  };

  useEffect(() => {
    if (adminOpen) void carregarUsuarios();
    // A atualização acontece sempre que o painel abre.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminOpen]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    const form = new FormData(event.currentTarget);
    const payload = Object.fromEntries(form.entries());
    try {
      if (mode === 'bootstrap') {
        const data = await request<{ usuario: User }>('/auth/bootstrap', { method: 'POST', body: JSON.stringify(payload) });
        setUser(data.usuario);
        setBootstrapAvailable(false);
        setNotice('Conta administrativa criada.');
      } else {
        const data = await request<{ usuario: User }>('/auth/login', { method: 'POST', body: JSON.stringify(payload) });
        setUser(data.usuario);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível concluir a solicitação.');
    } finally {
      setBusy(false);
    }
  };

  const atualizarUsuario = async (usuario: UserRow, status: UserStatus, papel = usuario.papel) => {
    setError('');
    setNotice('');
    try {
      await request(`/usuarios/${encodeURIComponent(usuario.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status, papel }),
      });
      setNotice(`Conta de ${usuario.nome} atualizada.`);
      await carregarUsuarios();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível atualizar o usuário.');
    }
  };

  const criarUsuario = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCreating(true);
    setError('');
    setNotice('');
    const form = new FormData(event.currentTarget);
    const payload = Object.fromEntries(form.entries());
    try {
      await request('/usuarios', { method: 'POST', body: JSON.stringify(payload) });
      setNotice(`Conta de ${String(payload.nome)} criada.`);
      setCreateOpen(false);
      await carregarUsuarios();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível criar o usuário.');
    } finally {
      setCreating(false);
    }
  };

  const salvarEdicao = async (event: FormEvent<HTMLFormElement>, usuario: UserRow) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    const form = new FormData(event.currentTarget);
    const payload: Record<string, string> = {
      nome: String(form.get('nome') || ''),
      email: String(form.get('email') || ''),
      papel: String(form.get('papel') || usuario.papel),
      status: String(form.get('status') || usuario.status),
    };
    const senha = String(form.get('senha') || '');
    if (senha) payload.senha = senha;
    try {
      await request(`/usuarios/${encodeURIComponent(usuario.id)}`, { method: 'PATCH', body: JSON.stringify(payload) });
      setNotice(`Conta de ${payload.nome} atualizada.`);
      setEditingId(null);
      await carregarUsuarios();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar as alterações.');
    } finally {
      setSaving(false);
    }
  };

  const excluirUsuario = async (usuario: UserRow) => {
    if (!window.confirm(`Excluir a conta de ${usuario.nome} (${usuario.email})? Esta ação não pode ser desfeita.`)) return;
    setError('');
    setNotice('');
    try {
      await request(`/usuarios/${encodeURIComponent(usuario.id)}`, { method: 'DELETE' });
      setNotice(`Conta de ${usuario.nome} excluída.`);
      if (editingId === usuario.id) setEditingId(null);
      await carregarUsuarios();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível excluir o usuário.');
    }
  };

  const sair = async () => {
    try { await request('/auth/sair', { method: 'POST', body: '{}' }); } catch { /* A sessão local será encerrada mesmo se a rede falhar. */ }
    setUser(null);
    setAdminOpen(false);
    setMode('login');
  };

  return (
    <AuthContext.Provider value={{
      user,
      signOut: sair,
      openUserManagement: () => { setError(''); setNotice(''); setCreateOpen(false); setEditingId(null); setAdminOpen(true); },
    }}>
      <>
      <div ref={appRef} className="auth-app">
        {children}
      </div>
      {(checking || !user) && (
        <div className="auth-screen" role="dialog" aria-modal="true" aria-labelledby="auth-title">
          <div className="auth-orbit auth-orbit-one" aria-hidden="true" />
          <div className="auth-orbit auth-orbit-two" aria-hidden="true" />
          <section className="auth-card">
            <div className="auth-card-glow" aria-hidden="true" />
            <div className="auth-card-content">
              <div className="auth-brand"><Marca /><div><strong>Wiserule</strong><span>Regra clara. Decisão segura.</span></div></div>
              {checking ? (
                <div className="auth-checking"><span className="auth-spinner" /> Verificando seu acesso...</div>
              ) : (
                <>
                  <div className="auth-heading">
                    <span className="auth-eyebrow">ACESSO À PLATAFORMA</span>
                    <h1 id="auth-title">{mode === 'bootstrap' ? 'Configurar administrador' : 'Entrar na plataforma'}</h1>
                    <p>{mode === 'bootstrap'
                      ? 'Crie a primeira conta administrativa com a chave de configuração fornecida.'
                      : 'Use o e-mail e a senha fornecidos pelo administrador.'}</p>
                  </div>
                  <form className="auth-form" onSubmit={handleSubmit}>
                    {mode === 'bootstrap' && <label>Nome completo<input name="nome" autoComplete="name" minLength={2} maxLength={100} placeholder="Como podemos chamar você?" required /></label>}
                    {mode === 'bootstrap' && <label>Chave de inicialização<input name="segredo" type="password" autoComplete="off" placeholder="Chave privada do administrador" required /></label>}
                    <label>E-mail<input name="email" type="email" autoComplete="email" maxLength={254} placeholder="voce@empresa.com.br" required /></label>
                    <label>Senha<input name="senha" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={SENHA_MINIMA} maxLength={128} placeholder="Sua senha" required /></label>
                    {error && <div className="auth-alert auth-alert-error" role="alert">{error}</div>}
                    {notice && <div className="auth-alert auth-alert-success" role="status">{notice}</div>}
                    <button className="auth-submit" type="submit" disabled={busy}>
                      {busy ? <><span className="auth-spinner" /> Aguarde...</> : mode === 'bootstrap' ? 'Criar administrador' : 'Entrar'}
                    </button>
                  </form>
                  {mode === 'bootstrap'
                    ? <button type="button" className="auth-bootstrap-link" onClick={() => { setError(''); setNotice(''); setMode('login'); }}>Voltar ao login</button>
                    : bootstrapAvailable && <button type="button" className="auth-bootstrap-link" onClick={() => { setError(''); setNotice(''); setMode('bootstrap'); }}>Configurar primeira conta administrativa</button>}
                </>
              )}
            </div>
          </section>
        </div>
      )}
      {adminOpen && user?.papel === 'admin' && (
        <div className="auth-admin-overlay" role="dialog" aria-modal="true" aria-labelledby="users-title">
          <section className="auth-admin-panel">
            <header className="auth-admin-header">
              <div><span className="auth-eyebrow">CONTROLE DE ACESSO</span><h2 id="users-title">Gerenciamento de usuários</h2><p>Crie, edite, ative ou exclua contas da plataforma.</p></div>
              <button type="button" className="auth-close" onClick={() => setAdminOpen(false)} aria-label="Fechar">×</button>
            </header>

            <div className="auth-user-toolbar">
              <button type="button" className="auth-new-user" onClick={() => { setError(''); setNotice(''); setCreateOpen((open) => !open); setEditingId(null); }}>
                {createOpen ? 'Fechar cadastro' : '+ Novo usuário'}
              </button>
              <span>{rows.length} conta(s) cadastrada(s)</span>
            </div>

            {createOpen && (
              <form className="auth-user-form" onSubmit={criarUsuario}>
                <h3>Nova conta</h3>
                <div className="auth-user-form-grid">
                  <label>Nome<input name="nome" autoComplete="off" minLength={2} maxLength={100} placeholder="Nome completo" required /></label>
                  <label>E-mail<input name="email" type="email" autoComplete="off" maxLength={254} placeholder="voce@empresa.com.br" required /></label>
                  <label>Senha inicial<input name="senha" type="password" autoComplete="new-password" minLength={SENHA_MINIMA} maxLength={128} placeholder={`Mínimo de ${SENHA_MINIMA} caracteres`} required /></label>
                  <label>Papel<select name="papel" defaultValue="usuario"><option value="usuario">Usuário</option><option value="admin">Administrador</option></select></label>
                  <label>Status<select name="status" defaultValue="ativo"><option value="ativo">Ativo</option><option value="pendente">Aguardando ativação</option><option value="recusado">Desativado</option></select></label>
                </div>
                {error && <div className="auth-alert auth-alert-error" role="alert">{error}</div>}
                <div className="auth-user-form-actions">
                  <button type="button" className="auth-cancel" onClick={() => setCreateOpen(false)}>Cancelar</button>
                  <button type="submit" className="auth-save" disabled={creating}>{creating ? 'Criando...' : 'Criar conta'}</button>
                </div>
              </form>
            )}

            {!createOpen && error && <div className="auth-alert auth-alert-error" role="alert">{error}</div>}
            {!createOpen && notice && <div className="auth-alert auth-alert-success" role="status">{notice}</div>}

            {loadingUsers ? <div className="auth-checking"><span className="auth-spinner" /> Carregando usuários...</div> : rows.length === 0 ? <div className="auth-empty">Nenhum usuário cadastrado.</div> : (
              <div className="auth-user-list">{rows.map((row) => editingId === row.id ? (
                <form className="auth-user-form auth-user-form-inline" key={row.id} onSubmit={(event) => void salvarEdicao(event, row)}>
                  <h3>Editar {row.nome}</h3>
                  <div className="auth-user-form-grid">
                    <label>Nome<input name="nome" defaultValue={row.nome} minLength={2} maxLength={100} required /></label>
                    <label>E-mail<input name="email" type="email" defaultValue={row.email} maxLength={254} required /></label>
                    <label>Nova senha (opcional)<input name="senha" type="password" autoComplete="new-password" minLength={SENHA_MINIMA} maxLength={128} placeholder="Deixe em branco para manter" /></label>
                    <label>Papel<select name="papel" defaultValue={row.papel}><option value="usuario">Usuário</option><option value="admin">Administrador</option></select></label>
                    <label>Status<select name="status" defaultValue={row.status}><option value="ativo">Ativo</option><option value="pendente">Aguardando ativação</option><option value="recusado">Desativado</option></select></label>
                  </div>
                  <div className="auth-user-form-actions">
                    <button type="button" className="auth-cancel" onClick={() => setEditingId(null)}>Cancelar</button>
                    <button type="submit" className="auth-save" disabled={saving}>{saving ? 'Salvando...' : 'Salvar alterações'}</button>
                  </div>
                </form>
              ) : (
                <article className="auth-user-item" key={row.id}>
                  <div className="auth-user-details">
                    <strong>{row.nome}</strong>
                    <span>{row.email}</span>
                    <small>
                      {new Date(`${row.criado_em.replace(' ', 'T')}Z`).toLocaleDateString('pt-BR')} · {row.papel === 'admin' ? 'Administrador' : 'Usuário'} ·{' '}
                      <b className={`auth-status auth-status-${row.status}`}>{rotuloStatus(row.status)}</b>
                    </small>
                  </div>
                  <div className="auth-user-actions">
                    {row.status !== 'ativo' && <button type="button" className="auth-approve" onClick={() => void atualizarUsuario(row, 'ativo')}>Ativar</button>}
                    {row.status === 'ativo' && row.id !== user.id && <button type="button" className="auth-reject" onClick={() => void atualizarUsuario(row, 'recusado')}>Desativar</button>}
                    <button type="button" className="auth-edit" onClick={() => { setError(''); setNotice(''); setCreateOpen(false); setEditingId(row.id); }}>Editar</button>
                    {row.id !== user.id && <button type="button" className="auth-role" onClick={() => void atualizarUsuario(row, row.status, row.papel === 'admin' ? 'usuario' : 'admin')}>{row.papel === 'admin' ? 'Remover admin' : 'Tornar admin'}</button>}
                    {row.id !== user.id && <button type="button" className="auth-delete" onClick={() => void excluirUsuario(row)}>Excluir</button>}
                  </div>
                </article>
              ))}</div>
            )}

            <footer className="auth-admin-footer">
              <span>Somente administradores podem criar, editar, ativar ou excluir contas.</span>
              <button type="button" onClick={() => void carregarUsuarios()}>Atualizar lista</button>
            </footer>
          </section>
        </div>
      )}
      </>
    </AuthContext.Provider>
  );
}
