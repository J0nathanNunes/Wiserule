/**
 * API principal del Worker Wiserule.
 * Equivalente a backend/main.py en Python.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getConfig, Env } from './config';
import { consultarCnpj, consultarCnpjFallback, emptyEmpresa } from './cnpj';
import { cruzarComEmissor, deveCruzarComEmissor } from './cruzamento_emissor';
import { consultarAliquotaServico, formatarIbptParaLlm } from './ibpt';
import { extraerDatosNfse, extraerDatosTexto, generarAnalisis, responderChatFiscal } from './llm';
import { codificarBase64, decodificarBase64 } from './encoding';
import { buscarOnline, formatearBuscaParaLlm } from './busca';
import { correlacionarPorCnae, formatarCorrelacaoParaLlm } from './correlacao';
import { formatearClasificacionParaLlm } from './classificacao';
import { salvarAnalise, listarAnalises, buscarAnalisePorId } from './db';
import { consultarNotas } from './geranet';
import { TareaAnalisis, generarTaskId } from './tarefas';
import { validarCnpj, validarUf } from './validacoes';
import {
  buscarUsuarioDaSessao,
  compararSegredo,
  criarCredencialSenha,
  criarSessao,
  DURACAO_SESSAO_SEGUNDOS,
  invalidarSessao,
  NOME_COOKIE_SESSAO,
  renovarAtividadeSessao,
  UsuarioAutenticado,
  validarEmail,
  validarSenha,
  verificarSenha,
} from './auth';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export { TareaAnalisis };

type CruzamentoConfirmado = {
  status: string;
  mensagem?: string;
  sugestoes: Array<{ campo: string; confianca: 'forte' | 'fraca' }>;
  divergencias_resolvidas: string[];
};

/**
 * Normaliza encoding de texto que pode ter sido corrompido por encoding duplo.
 * O OpenRouter às vezes retorna texto UTF-8 que é interpretado como Latin-1.
 */
function normalizarEncoding(texto: string): string {
  if (!texto) return texto;

  // Mapeamento manual de caracteres corrompidos comuns
  const mapa: Record<string, string> = {
    '├í': 'í', '├¡': 'í', '├│': 'ó',
    '├ú': 'ú', '├║': 'ú', '├é': 'é', '├ë': 'ë',
    '├â': 'â', '├Á': 'Á', '├É': 'É', '├Í': 'Í',
    '├Ó': 'Ó', '├Ú': 'Ú', '├ç': 'ç', '├Ç': 'Ç',
    '├úo': 'ção', '├úes': 'ções',
    '├¡vel': 'ível', '├¡veis': 'íveis',
    'T├®cnico': 'Técnico', 'T├®cnico-Jur├¡dico': 'Técnico-Jurídico',
    'Jur├¡dico': 'Jurídico', 'An├ílise': 'Análise',
    'conclu├¡da': 'concluída', 'conclu├¡do': 'concluído',
    '├ü': 'Á', '├ô': 'Ô', '├û': 'Û', '├ê': 'Ê',
    '├¬': 'Ã',
    'ƒøá´©Å': '🛠️', 'ÔÜû´©Å': '⚖️', 'ƒº«': '🧮',
    'ƒôì': '📍', 'ƒöó': '🔢', 'ƒº¥': '🧾',
    'ƒÆ¼': '💬', 'ÔåÆ': '→',
  };

  let resultado = texto;
  for (const [corrompido, correto] of Object.entries(mapa)) {
    resultado = resultado.split(corrompido).join(correto);
  }

  return resultado;
}

function parseValorMonetario(valor: string): number {
  const texto = valor.trim().replace(/[^\d,.-]/g, '');
  if (!texto) return 0;
  const normalizado = texto.includes(',') && texto.includes('.')
    ? texto.lastIndexOf(',') > texto.lastIndexOf('.')
      ? texto.replace(/\./g, '').replace(',', '.')
      : texto.replace(/,/g, '')
    : texto.includes(',')
      ? texto.replace(',', '.')
      : texto;
  const numero = Number(normalizado);
  return Number.isFinite(numero) ? numero : 0;
}

function arquivoCorrespondeExtensao(bytes: Uint8Array, extensao: string): boolean {
  if (extensao === 'pdf') {
    const cabecalho = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
    return cabecalho.includes('%PDF-');
  }
  if (extensao === 'png') {
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, indice) => bytes[indice] === byte);
  }
  if (extensao === 'jpg' || extensao === 'jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return false;
}


const app = new Hono<{ Bindings: Env; Variables: { usuario: UsuarioAutenticado } }>();

// CORS
app.use(
  '/api/*',
  cors({
    origin: (origin, c) => {
      const config = getConfig(c.env);
      if (config.corsOrigins.includes(origin)) return origin;
      return config.corsOrigins[0];
    },
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  })
);

const opcoesCookieSessao = {
  httpOnly: true as const,
  secure: true,
  sameSite: 'None' as const,
  path: '/',
  maxAge: DURACAO_SESSAO_SEGUNDOS,
};

function idNovoUsuario(): string {
  return crypto.randomUUID();
}

// Apenas autenticação, saúde e inicialização controlada são públicas.
app.use('/api/*', async (c, next) => {
  const caminho = new URL(c.req.url).pathname;
  const metodo = c.req.method.toUpperCase();
  const origem = c.req.header('Origin');
  if (
    caminho.startsWith('/api/auth/') &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(metodo) &&
    (!origem || !getConfig(c.env).corsOrigins.includes(origem))
  ) {
    return c.json({ status: 'error', error: 'Origem da solicitação não autorizada.' }, 403);
  }
  if (
    caminho.startsWith('/api/auth/') ||
    caminho === '/api/health' ||
    caminho === '/api/health/detalhado'
  ) return next();

  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);

  const token = getCookie(c, NOME_COOKIE_SESSAO);
  const usuario = token ? await buscarUsuarioDaSessao(c.env.DB, token) : null;
  if (!usuario) {
    if (token) {
      // Sessão vencida por inatividade ou validade absoluta: remove do banco e do navegador.
      await invalidarSessao(c.env.DB, token).catch(() => {});
      deleteCookie(c, NOME_COOKIE_SESSAO, { path: '/', secure: true, sameSite: 'None' });
    }
    return c.json({ status: 'error', error: 'Sua sessão expirou por inatividade. Entre novamente.' }, 401);
  }

  // Cada requisição autenticada renova a janela de 10 minutos de inatividade.
  // Consultas automáticas (polling de notificações) não contam como atividade
  // do usuário, para que a sessão expire de fato após 10 minutos de inatividade.
  const consultaAutomatica = new URL(c.req.url).searchParams.get('automatico') === '1';
  if (token && !consultaAutomatica) c.executionCtx.waitUntil(renovarAtividadeSessao(c.env.DB, token).catch((e) => console.error('[AUTH] Falha ao renovar atividade da sessão:', e)));

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(metodo)) {
    if (!origem || !getConfig(c.env).corsOrigins.includes(origem)) {
      return c.json({ status: 'error', error: 'Origem da solicitação não autorizada.' }, 403);
    }
  }

  c.set('usuario', usuario);
  await next();
  if (c.res.status >= 500 && c.env.DB && c.env.DB.prepare) {
    const caminho = new URL(c.req.url).pathname;
    c.executionCtx.waitUntil((async () => {
      try {
        await c.env.DB.prepare(
          `INSERT INTO notificacoes_usuario (usuario_id, tipo, titulo, mensagem)
           SELECT id, 'erro', 'Falha no sistema', ? FROM usuarios WHERE status = 'ativo' AND (id = ? OR papel = 'admin')`,
        ).bind(`A solicitação ${c.req.method} ${caminho} falhou no servidor.`, usuario.id).run();
      } catch (e) {
        console.error('[AUTH] Falha ao registrar erro como notificação:', e);
      }
    })());
  }
  return c.res;
});

app.onError((error, c) => {
  console.error('[API] Erro não tratado:', error);
  const usuario = c.get('usuario');
  if (c.env.DB && usuario && c.env.DB.prepare) {
    c.executionCtx.waitUntil(c.env.DB.prepare(
      'INSERT INTO notificacoes_usuario (usuario_id, tipo, titulo, mensagem) VALUES (?, ?, ?, ?)',
    ).bind(usuario.id, 'erro', 'Falha em uma operação', `A operação ${c.req.method} ${new URL(c.req.url).pathname} falhou. Tente novamente.`).run().catch((e) => console.error('[AUTH] Falha ao registrar notificação:', e)));
  }
  return c.json({ status: 'error', error: 'Ocorreu um erro inesperado. Tente novamente.' }, 500);
});

app.post('/api/auth/bootstrap', async (c) => {
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);
  if (!c.env.AUTH_BOOTSTRAP_SECRET) return c.json({ status: 'error', error: 'A inicialização administrativa não está habilitada.' }, 503);

  const body = await c.req.json<{ nome?: string; email?: string; senha?: string; segredo?: string }>().catch(() => null);
  const ip = c.req.header('CF-Connecting-IP') || 'desconhecido';
  let tentativasBootstrap: { total: number } | null;
  try {
    tentativasBootstrap = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total FROM tentativas_login
       WHERE email = ? AND tentada_em > datetime('now', '-15 minutes')`,
    ).bind(`bootstrap:${ip}`).first<{ total: number }>();
    if ((tentativasBootstrap?.total || 0) >= 5) {
      return c.json({ status: 'error', error: 'Limite de tentativas atingido. Aguarde 15 minutos.' }, 429);
    }
    await c.env.DB.prepare('INSERT INTO tentativas_login (email, ip) VALUES (?, ?)').bind(`bootstrap:${ip}`, ip).run();
    await c.env.DB.prepare("DELETE FROM tentativas_login WHERE tentada_em < datetime('now', '-1 day')").run();
  } catch (e) {
    console.error('[AUTH] Falha ao consultar limite de inicialização:', e);
    return c.json({ status: 'error', error: 'Falha no banco ao preparar a inicialização administrativa. Confirme a migração da tabela tentativas_login.' }, 503);
  }
  const nome = body?.nome?.trim() || '';
  const email = body?.email?.trim().toLowerCase() || '';
  const senha = body?.senha || '';
  if (!body || !compararSegredo(body.segredo || '', c.env.AUTH_BOOTSTRAP_SECRET)) {
    return c.json({ status: 'error', error: 'Não foi possível validar a inicialização.' }, 403);
  }
  if (nome.length < 2 || nome.length > 100 || !validarEmail(email) || !validarSenha(senha)) {
    return c.json({ status: 'error', error: 'Informe nome, e-mail válido e senha com pelo menos 6 caracteres.' }, 400);
  }

  let admins: { total: number } | null;
  try {
    admins = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM usuarios WHERE papel = 'admin'").first<{ total: number }>();
  } catch (e) {
    console.error('[AUTH] Falha ao consultar administradores:', e);
    return c.json({ status: 'error', error: 'Falha no banco ao verificar a conta administrativa. Confirme se a migração foi aplicada ao D1 vinculado ao Worker.' }, 503);
  }
  if ((admins?.total || 0) > 0) return c.json({ status: 'error', error: 'A conta administrativa inicial já foi criada.' }, 409);

  let credencial: Awaited<ReturnType<typeof criarCredencialSenha>>;
  try {
    credencial = await criarCredencialSenha(senha);
  } catch (e) {
    console.error('[AUTH] Falha ao gerar hash da senha:', e);
    return c.json({ status: 'error', error: 'O Worker não conseguiu gerar o hash da senha. Verifique a compatibilidade do ambiente criptográfico.' }, 500);
  }
  const id = idNovoUsuario();
  try {
    const resultado = await c.env.DB.prepare(
      `INSERT INTO usuarios (id, nome, email, senha_hash, senha_salt, papel, status)
       SELECT ?, ?, ?, ?, ?, 'admin', 'ativo'
       WHERE NOT EXISTS (SELECT 1 FROM usuarios WHERE papel = 'admin')`,
    ).bind(id, nome, email, credencial.hash, credencial.salt).run();
    if (!resultado.meta.changes) return c.json({ status: 'error', error: 'A conta administrativa inicial já foi criada.' }, 409);
  } catch (e) {
    console.error('[AUTH] Falha ao inserir primeiro administrador:', e);
    return c.json({ status: 'error', error: 'Não foi possível gravar a conta no D1. Verifique a tabela usuarios, os campos da migração e se o e-mail já está cadastrado.' }, 500);
  }

  let token: string;
  try {
    token = await criarSessao(c.env.DB, id);
  } catch (e) {
    console.error('[AUTH] Conta criada, mas houve falha ao abrir sessão:', e);
    return c.json({ status: 'sucesso', usuario: { id, nome, email, papel: 'admin', status: 'ativo' }, aviso: 'Conta criada. Entre novamente com e-mail e senha para abrir uma sessão.' }, 201);
  }
  setCookie(c, NOME_COOKIE_SESSAO, token, opcoesCookieSessao);
  return c.json({ status: 'sucesso', usuario: { id, nome, email, papel: 'admin', status: 'ativo' } }, 201);
});

app.get('/api/auth/configuracao', async (c) => {
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);
  const admin = await c.env.DB.prepare("SELECT 1 AS configurado FROM usuarios WHERE papel = 'admin' LIMIT 1").first();
  return c.json({ status: 'sucesso', inicializacaoDisponivel: !admin && Boolean(c.env.AUTH_BOOTSTRAP_SECRET) });
});

app.post('/api/auth/login', async (c) => {
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);
  const body = await c.req.json<{ email?: string; senha?: string }>().catch(() => null);
  const email = body?.email?.trim().toLowerCase() || '';
  const senha = body?.senha || '';
  if (!email || !senha || email.length > 254 || senha.length > 128) {
    return c.json({ status: 'error', error: 'Informe e-mail e senha.' }, 400);
  }
  const ip = c.req.header('CF-Connecting-IP') || 'desconhecido';
  let tentativas: { total: number } | null;
  try {
    tentativas = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total FROM tentativas_login
       WHERE email = ? COLLATE NOCASE AND ip = ? AND tentada_em > datetime('now', '-15 minutes')`,
    ).bind(email, ip).first<{ total: number }>();
  } catch (e) {
    console.error('[AUTH] Falha ao consultar tentativas de login:', e);
    return c.json({ status: 'error', error: 'Falha no banco ao validar o login. Confirme a migração da tabela tentativas_login.' }, 503);
  }
  if ((tentativas?.total || 0) >= 10) {
    return c.json({ status: 'error', error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' }, 429);
  }
  try {
    await c.env.DB.prepare('INSERT INTO tentativas_login (email, ip) VALUES (?, ?)').bind(email, ip).run();
    await c.env.DB.prepare("DELETE FROM tentativas_login WHERE tentada_em < datetime('now', '-1 day')").run();
  } catch (e) {
    console.error('[AUTH] Falha ao registrar tentativa de login:', e);
    return c.json({ status: 'error', error: 'Falha no banco ao registrar a tentativa de login.' }, 503);
  }
  let usuario: { id: string; nome: string; email: string; senha_hash: string; senha_salt: string; papel: 'admin' | 'usuario'; status: 'pendente' | 'ativo' | 'recusado' } | null;
  try {
    usuario = await c.env.DB.prepare(
      'SELECT id, nome, email, senha_hash, senha_salt, papel, status FROM usuarios WHERE email = ? COLLATE NOCASE',
    ).bind(email).first<{ id: string; nome: string; email: string; senha_hash: string; senha_salt: string; papel: 'admin' | 'usuario'; status: 'pendente' | 'ativo' | 'recusado' }>();
  } catch (e) {
    console.error('[AUTH] Falha ao consultar usuário no login:', e);
    return c.json({ status: 'error', error: 'Falha no banco ao consultar o cadastro. Confirme a migração da tabela usuarios.' }, 503);
  }
  let senhaValida = false;
  try {
    senhaValida = Boolean(usuario) && await verificarSenha(senha, usuario!.senha_hash, usuario!.senha_salt);
  } catch (e) {
    console.error('[AUTH] Falha ao verificar senha:', e);
    return c.json({ status: 'error', error: 'Não foi possível validar a senha agora. Tente novamente.' }, 500);
  }
  if (!senhaValida || !usuario) {
    return c.json({ status: 'error', error: 'E-mail ou senha incorretos.' }, 401);
  }
  if (usuario.status !== 'ativo') {
    const mensagem = usuario.status === 'pendente'
      ? 'Seu cadastro ainda aguarda aprovação de um administrador.'
      : 'Este cadastro não foi aprovado. Entre em contato com um administrador.';
    return c.json({ status: 'pendente', error: mensagem }, 403);
  }
  await c.env.DB.prepare('DELETE FROM tentativas_login WHERE email = ? COLLATE NOCASE AND ip = ?').bind(email, ip).run();
  const tokenAnterior = getCookie(c, NOME_COOKIE_SESSAO);
  if (tokenAnterior) await invalidarSessao(c.env.DB, tokenAnterior);
  const token = await criarSessao(c.env.DB, usuario.id);
  setCookie(c, NOME_COOKIE_SESSAO, token, opcoesCookieSessao);
  return c.json({ status: 'sucesso', usuario: { id: usuario.id, nome: usuario.nome, email: usuario.email, papel: usuario.papel, status: 'ativo' } });
});

app.get('/api/auth/sessao', async (c) => {
  if (!c.env.DB) return c.json({ status: 'error', usuario: null }, 503);
  try {
    const token = getCookie(c, NOME_COOKIE_SESSAO);
    const usuario = token ? await buscarUsuarioDaSessao(c.env.DB, token) : null;
    return c.json({ status: 'sucesso', usuario });
  } catch (e) {
    console.error('[AUTH] Falha ao consultar sessão:', e);
    // Sem sessão válida o app deve seguir para o login, não falhar com 500.
    return c.json({ status: 'sucesso', usuario: null });
  }
});

app.post('/api/auth/sair', async (c) => {
  if (c.env.DB) {
    const token = getCookie(c, NOME_COOKIE_SESSAO);
    if (token) await invalidarSessao(c.env.DB, token);
  }
  deleteCookie(c, NOME_COOKIE_SESSAO, { path: '/', secure: true, sameSite: 'None' });
  return c.json({ status: 'sucesso' });
});

app.get('/api/usuarios', async (c) => {
  if (c.get('usuario').papel !== 'admin') return c.json({ status: 'error', error: 'Apenas administradores podem gerenciar usuários.' }, 403);
  const usuarios = await c.env.DB.prepare(
    `SELECT id, nome, email, papel, status, criado_em, atualizado_em
     FROM usuarios ORDER BY CASE status WHEN 'pendente' THEN 0 WHEN 'ativo' THEN 1 ELSE 2 END, criado_em DESC`,
  ).all();
  return c.json({ status: 'sucesso', usuarios: usuarios.results || [] });
});

// Cadastro de usuários é exclusivo de administradores: não existe
// autoatendimento de acesso (a antiga rota pública /api/auth/cadastro foi removida).
app.post('/api/usuarios', async (c) => {
  const administrador = c.get('usuario');
  if (administrador.papel !== 'admin') return c.json({ status: 'error', error: 'Apenas administradores podem criar usuários.' }, 403);
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);

  const body = await c.req.json<{ nome?: string; email?: string; senha?: string; papel?: string; status?: string }>().catch(() => null);
  const nome = body?.nome?.trim() || '';
  const email = body?.email?.trim().toLowerCase() || '';
  const senha = body?.senha || '';
  const papel = body?.papel === 'admin' ? 'admin' : 'usuario';
  const status = ['ativo', 'pendente', 'recusado'].includes(body?.status || '') ? body!.status! : 'ativo';

  if (!body || nome.length < 2 || nome.length > 100 || !validarEmail(email) || !validarSenha(senha)) {
    return c.json({ status: 'error', error: 'Informe nome, e-mail válido e senha com pelo menos 6 caracteres.' }, 400);
  }

  const credencial = await criarCredencialSenha(senha);
  const id = idNovoUsuario();
  try {
    await c.env.DB.prepare(
      `INSERT INTO usuarios (id, nome, email, senha_hash, senha_salt, papel, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, nome, email, credencial.hash, credencial.salt, papel, status).run();
  } catch {
    return c.json({ status: 'error', error: 'Já existe um usuário com este e-mail.' }, 409);
  }

  if (status === 'ativo') {
    try {
      await c.env.DB.prepare(
        `INSERT INTO notificacoes_usuario (usuario_id, tipo, titulo, mensagem)
         VALUES (?, 'acesso', 'Conta criada', 'Sua conta no Wiserule foi criada por um administrador.')`,
      ).bind(id).run();
    } catch (e) {
      console.error('[AUTH] Falha ao notificar usuário criado:', e);
    }
  }

  return c.json({ status: 'sucesso', usuario: { id, nome, email, papel, status } }, 201);
});

app.get('/api/notificacoes', async (c) => {
  const usuarioId = c.get('usuario').id;
  try {
    const [notificacoes, contagem] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, tipo, titulo, mensagem, lida, criado_em
         FROM notificacoes_usuario WHERE usuario_id = ?
         ORDER BY criado_em DESC LIMIT 100`,
      ).bind(usuarioId).all(),
      c.env.DB.prepare('SELECT COUNT(*) AS total FROM notificacoes_usuario WHERE usuario_id = ? AND lida = 0')
        .bind(usuarioId).first<{ total: number }>(),
    ]);
    return c.json({ status: 'sucesso', notificacoes: notificacoes.results || [], nao_lidas: contagem?.total || 0 });
  } catch (e) {
    console.error('[AUTH] Falha ao consultar notificações:', e);
    // Sem a tabela de notificações o app continua utilizável, apenas sem histórico.
    return c.json({ status: 'sucesso', notificacoes: [], nao_lidas: 0, aviso: 'Central de notificações indisponível. Aplique a migração 004 no D1.' });
  }
});

app.patch('/api/notificacoes/lidas', async (c) => {
  await c.env.DB.prepare('UPDATE notificacoes_usuario SET lida = 1 WHERE usuario_id = ? AND lida = 0')
    .bind(c.get('usuario').id).run();
  return c.json({ status: 'sucesso' });
});

app.patch('/api/notificacoes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id < 1) return c.json({ status: 'error', error: 'Notificação inválida.' }, 400);
  const resultado = await c.env.DB.prepare('UPDATE notificacoes_usuario SET lida = 1 WHERE id = ? AND usuario_id = ?')
    .bind(id, c.get('usuario').id).run();
  if (!resultado.meta.changes) return c.json({ status: 'error', error: 'Notificação não encontrada.' }, 404);
  return c.json({ status: 'sucesso' });
});

app.delete('/api/notificacoes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id < 1) return c.json({ status: 'error', error: 'Notificação inválida.' }, 400);
  const resultado = await c.env.DB.prepare('DELETE FROM notificacoes_usuario WHERE id = ? AND usuario_id = ?')
    .bind(id, c.get('usuario').id).run();
  if (!resultado.meta.changes) return c.json({ status: 'error', error: 'Notificação não encontrada.' }, 404);
  return c.json({ status: 'sucesso' });
});

app.patch('/api/usuarios/:id', async (c) => {
  const administrador = c.get('usuario');
  if (administrador.papel !== 'admin') return c.json({ status: 'error', error: 'Apenas administradores podem gerenciar usuários.' }, 403);
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);

  const id = c.req.param('id');
  const body = await c.req.json<{ nome?: string; email?: string; senha?: string; papel?: string; status?: string }>().catch(() => null);
  if (!body) return c.json({ status: 'error', error: 'Ação de gerenciamento inválida.' }, 400);

  const atual = await c.env.DB.prepare(
    'SELECT nome, email, papel, status FROM usuarios WHERE id = ?',
  ).bind(id).first<{ nome: string; email: string; papel: 'admin' | 'usuario'; status: 'pendente' | 'ativo' | 'recusado' }>();
  if (!atual) return c.json({ status: 'error', error: 'Usuário não encontrado.' }, 404);

  const nome = body.nome !== undefined ? body.nome.trim() : atual.nome;
  const email = body.email !== undefined ? body.email.trim().toLowerCase() : atual.email;
  const papel = body.papel !== undefined ? body.papel : atual.papel;
  const status = body.status !== undefined ? body.status : atual.status;
  const senha = body.senha || '';

  if (nome.length < 2 || nome.length > 100 || !validarEmail(email)) {
    return c.json({ status: 'error', error: 'Informe nome e e-mail válidos.' }, 400);
  }
  if (!['usuario', 'admin'].includes(papel)) {
    return c.json({ status: 'error', error: 'Papel inválido.' }, 400);
  }
  if (!['pendente', 'ativo', 'recusado'].includes(status)) {
    return c.json({ status: 'error', error: 'Status inválido.' }, 400);
  }
  if (senha && !validarSenha(senha)) {
    return c.json({ status: 'error', error: 'A nova senha deve ter entre 6 e 128 caracteres.' }, 400);
  }

  if (id === administrador.id && (status !== 'ativo' || papel !== 'admin')) {
    return c.json({ status: 'error', error: 'Não é possível remover o próprio acesso administrativo.' }, 400);
  }
  if (atual.papel === 'admin' && atual.status === 'ativo' && (status !== 'ativo' || papel !== 'admin')) {
    const outrosAdmins = await c.env.DB.prepare(
      "SELECT COUNT(*) AS total FROM usuarios WHERE papel = 'admin' AND status = 'ativo' AND id <> ?",
    ).bind(id).first<{ total: number }>();
    if ((outrosAdmins?.total || 0) === 0) {
      return c.json({ status: 'error', error: 'Mantenha pelo menos um administrador ativo no sistema.' }, 400);
    }
  }

  const credencial = senha ? await criarCredencialSenha(senha) : null;
  try {
    if (credencial) {
      await c.env.DB.prepare(
        `UPDATE usuarios
         SET nome = ?, email = ?, papel = ?, status = ?, senha_hash = ?, senha_salt = ?, atualizado_em = datetime('now')
         WHERE id = ?`,
      ).bind(nome, email, papel, status, credencial.hash, credencial.salt, id).run();
    } else {
      await c.env.DB.prepare(
        `UPDATE usuarios
         SET nome = ?, email = ?, papel = ?, status = ?, atualizado_em = datetime('now')
         WHERE id = ?`,
      ).bind(nome, email, papel, status, id).run();
    }
  } catch {
    return c.json({ status: 'error', error: 'Já existe um usuário com este e-mail.' }, 409);
  }

  // Desativar ou trocar a senha encerra sessões; a sessão do próprio admin é preservada.
  if ((status !== 'ativo' || senha) && id !== administrador.id) {
    await c.env.DB.prepare('DELETE FROM sessoes_usuario WHERE usuario_id = ?').bind(id).run();
  }

  if (status !== atual.status) {
    try {
      const titulo = status === 'ativo'
        ? 'Acesso aprovado'
        : atual.status === 'ativo'
          ? 'Acesso desativado'
          : 'Solicitação de acesso recusada';
      const mensagem = status === 'ativo'
        ? 'Seu acesso ao Wiserule foi liberado.'
        : atual.status === 'ativo'
          ? 'Seu acesso ao Wiserule foi desativado por um administrador.'
          : 'Sua solicitação não foi aprovada. Se necessário, fale com um administrador.';
      await c.env.DB.prepare(
        `INSERT INTO notificacoes_usuario (usuario_id, tipo, titulo, mensagem)
         VALUES (?, 'acesso', ?, ?)`,
      ).bind(id, titulo, mensagem).run();
    } catch (e) {
      console.error('[AUTH] Falha ao notificar usuário sobre a decisão de acesso:', e);
    }
  }

  return c.json({ status: 'sucesso', usuario: { id, nome, email, papel, status } });
});

app.delete('/api/usuarios/:id', async (c) => {
  const administrador = c.get('usuario');
  if (administrador.papel !== 'admin') return c.json({ status: 'error', error: 'Apenas administradores podem excluir usuários.' }, 403);
  if (!c.env.DB) return c.json({ status: 'error', error: 'O banco de dados não está configurado.' }, 503);

  const id = c.req.param('id');
  if (id === administrador.id) {
    return c.json({ status: 'error', error: 'Não é possível excluir a própria conta.' }, 400);
  }

  const atual = await c.env.DB.prepare(
    'SELECT papel, status FROM usuarios WHERE id = ?',
  ).bind(id).first<{ papel: 'admin' | 'usuario'; status: string }>();
  if (!atual) return c.json({ status: 'error', error: 'Usuário não encontrado.' }, 404);

  if (atual.papel === 'admin' && atual.status === 'ativo') {
    const outrosAdmins = await c.env.DB.prepare(
      "SELECT COUNT(*) AS total FROM usuarios WHERE papel = 'admin' AND status = 'ativo' AND id <> ?",
    ).bind(id).first<{ total: number }>();
    if ((outrosAdmins?.total || 0) === 0) {
      return c.json({ status: 'error', error: 'Mantenha pelo menos um administrador ativo no sistema.' }, 400);
    }
  }

  await c.env.DB.prepare('DELETE FROM sessoes_usuario WHERE usuario_id = ?').bind(id).run().catch(() => {});
  await c.env.DB.prepare('DELETE FROM notificacoes_usuario WHERE usuario_id = ?').bind(id).run().catch(() => {});
  const resultado = await c.env.DB.prepare('DELETE FROM usuarios WHERE id = ?').bind(id).run();
  if (!resultado.meta.changes) return c.json({ status: 'error', error: 'Usuário não encontrado.' }, 404);

  return c.json({ status: 'sucesso' });
});

// Health check
app.get('/api/health', (c) => {
  const env = c.env;
  return c.json({
    status: 'ok',
    app: env.APP_NAME || 'Wiserule',
    apis_configured: {
      openrouter: Boolean(env.OPENROUTER_API_KEY),
      tavily: Boolean(env.TAVILY_API_KEY),
      geranet: Boolean(env.GERANET_API_KEY),
      d1: Boolean(env.DB),
    },
  });
});

// Health detallado
app.get('/api/health/detalhado', (c) => {
  const env = c.env;
  return c.json({
    app: env.APP_NAME || 'Wiserule',
    timestamp: new Date().toISOString(),
    apis: {
      openrouter: { status: env.OPENROUTER_API_KEY ? 'online' : 'no_configurada', configurada: Boolean(env.OPENROUTER_API_KEY) },
      minhareceita: { status: 'online', configurada: true },
      tavily: { status: env.TAVILY_API_KEY ? 'online' : 'no_configurada', configurada: Boolean(env.TAVILY_API_KEY) },
      geranet: { status: env.GERANET_API_KEY ? 'online' : 'no_configurada', configurada: Boolean(env.GERANET_API_KEY) },
      d1: { status: env.DB ? 'online' : 'no_configurada', configurada: Boolean(env.DB) },
      backend: { status: 'online', version: '2.0.0' },
    },
  });
});

// Conversa fiscal, independente do fluxo de análise de NFSe.
app.post('/api/chat', async (c) => {
  const apiKey = c.env.OPENROUTER_API_KEY || '';
  if (!apiKey) {
    return c.json({ status: 'error', error: 'O assistente fiscal não está configurado no momento.' }, 503);
  }

  try {
    const body = await c.req.json<{ mensagens?: unknown }>();
    if (!Array.isArray(body.mensagens) || body.mensagens.length === 0 || body.mensagens.length > 12) {
      return c.json({ status: 'error', error: 'Envie uma conversa com até 12 mensagens.' }, 400);
    }

    const mensagens: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    let totalCaracteres = 0;
    for (const item of body.mensagens) {
      if (!item || typeof item !== 'object') {
        return c.json({ status: 'error', error: 'Formato de mensagem inválido.' }, 400);
      }
      const mensagem = item as { role?: unknown; content?: unknown };
      if ((mensagem.role !== 'user' && mensagem.role !== 'assistant') || typeof mensagem.content !== 'string') {
        return c.json({ status: 'error', error: 'Formato de mensagem inválido.' }, 400);
      }
      const content = mensagem.content.trim();
      if (!content || content.length > 4000) {
        return c.json({ status: 'error', error: 'Cada mensagem deve ter entre 1 e 4.000 caracteres.' }, 400);
      }
      totalCaracteres += content.length;
      mensagens.push({ role: mensagem.role, content });
    }

    if (totalCaracteres > 10000 || mensagens[mensagens.length - 1].role !== 'user') {
      return c.json({ status: 'error', error: 'A conversa é longa demais ou não termina com uma pergunta do usuário.' }, 400);
    }

    const resultado = await responderChatFiscal(mensagens, getConfig(c.env), apiKey);
    if (!resultado.ok || !resultado.resposta) {
      console.error('[CHAT] Falha ao gerar resposta fiscal:', resultado.error);
      return c.json({ status: 'error', error: 'Não foi possível responder agora. Tente novamente em instantes.' }, 502);
    }

    return c.json({ status: 'sucesso', resposta: resultado.resposta });
  } catch (e) {
    console.error('[CHAT] Erro na conversa fiscal:', e);
    return c.json({ status: 'error', error: 'Não foi possível processar a mensagem.' }, 400);
  }
});

/**
 * Fluxo de análise confirmada: valida os dados e inicia a tarefa no Durable
 * Object (Fases 2-6). Usado tanto pela confirmação humana no modal quanto pela
 * dispensa de revisão (layout nacional + confiança alta), com o mesmo código.
 */
async function processarAnaliseConfirmada(
  c: any,
  env: any,
  config: any,
  form: FormData,
  archivo: File | null,
  cruzamento: { status: string; mensagem?: string; sugestoes: Array<{ campo: string; confianca: 'forte' | 'fraca' }>; divergencias_resolvidas: string[] } | null,
  textoLayout: string,
  layoutNacional: boolean,
): Promise<Response> {
  const extraer = (campo: string) => form.get(campo)?.toString() || '';
  const cnpjForm = extraer('cnpj');
  const servico = extraer('servico');
  const servicoDescricao = extraer('servico_descricao');
  const cnpjTomador = extraer('cnpj_tomador');
  const codigoServicoNfse = extraer('codigo_servico_nfse');
  const itemListaLc116 = extraer('item_lista_lc116');
  const valorForm = extraer('valor');
  const valorLiquidoForm = extraer('valor_liquido');
  const retencaoIssNfse = extraer('iss_retencao');
  const numeroNfse = extraer('numero_nfse');
  const dataEmissao = extraer('data_emissao');
  const simplesNacionalNfse = extraer('simples_nacional_nfse');
  const meiNfse = extraer('mei_nfse') === 'true';
  const cidade = extraer('cidade');
  const uf = extraer('uf');

  const valor = parseValorMonetario(valorForm);
  const valorLiquido = valorLiquidoForm ? parseValorMonetario(valorLiquidoForm) : undefined;

  // Origem de cada campo da nota: emissor (Geranet) > usuário > OCR.
  const origemDados: Record<string, string> = {
    numero: numeroNfse ? 'OCR' : 'não extraído',
    data_emissao: dataEmissao ? 'OCR' : 'não extraído',
    cnpj_prestador: 'OCR',
    cnpj_tomador: cnpjTomador ? 'OCR' : 'não extraído',
    codigo_servico: codigoServicoNfse ? 'OCR' : 'não extraído',
    valor_bruto: valorForm ? 'OCR' : 'não extraído',
    valor_liquido: valorLiquidoForm ? 'OCR' : 'não extraído',
    iss_retencao_declarada: retencaoIssNfse ? 'OCR' : 'não extraído',
  };
  if (cruzamento && cruzamento.sugestoes) {
    for (const sugestao of cruzamento.sugestoes) {
      if (sugestao.confianca === 'forte') {
        const mapa: Record<string, string> = {
          numero_nfse: 'numero',
          valor: 'valor_bruto',
          valor_liquido: 'valor_liquido',
          data_emissao: 'data_emissao',
          cnpj_tomador: 'cnpj_tomador',
          codigo_servico_nfse: 'codigo_servico',
          iss_retencao: 'iss_retencao_declarada',
        };
        const chave = mapa[sugestao.campo];
        if (chave) origemDados[chave] = 'emissor (Geranet)';
      }
    }
  }

  if (servico.trim().length < 3 || cidade.trim().length < 2 || !uf || valor <= 0) {
    return c.json({
      status: 'error',
      error: 'Dados insuficientes. Confirme CNPJ do prestador, serviço, valor, cidade e UF da NFSe.',
    }, 422);
  }

  const cnpjLimpio = cnpjForm.replace(/\D/g, '');
  if (!validarCnpj(cnpjLimpio)) {
    return c.json({ status: 'error', error: 'O CNPJ informado/extraído é inválido. Confirme o CNPJ do prestador na NFSe.' }, 422);
  }
  if (!validarUf(uf)) {
    return c.json({ status: 'error', error: `UF inválida: ${uf}. Confirme a UF do município de prestação.` }, 422);
  }

  // --- FASE 2: Consultas paralelas ---
  const taskId = generarTaskId();
  const id = env.DB ? `${taskId}` : taskId;
  const doId = env.TAREA_ANALISIS.idFromName(id);
  const doObj = env.TAREA_ANALISIS.get(doId);
  await doObj.fetch(`https://tarea/${id}/inicializar`, {
    method: 'POST',
    body: JSON.stringify({ id: taskId }),
  });

  const inicioEm = new Date().toISOString();
  const actualizarEtapa = (etapa: string, progreso: number) =>
    doObj.fetch(`https://tarea/${id}/actualizar`, {
      method: 'POST',
      body: JSON.stringify({ status: 'procesando', progreso, etapa_actual: etapa, inicio_em: inicioEm }),
    });

  await actualizarEtapa('Consultando Receita Federal...', 20);
  const empresa = await consultarCnpj(cnpjLimpio, config.minhaReceitaUrl);
  if (!empresa.razao_social && empresa.situacao && empresa.situacao.startsWith('Erro')) {
    const fallback = await consultarCnpjFallback(cnpjLimpio);
    if (fallback.razao_social) {
      Object.assign(empresa, fallback);
    }
  }
  const correlacion = correlacionarPorCnae(empresa.cnae_codigo, `${servico} ${codigoServicoNfse}`.trim());
  const correlacionFormatada = formatarCorrelacaoParaLlm(correlacion);

  // --- FASE 3: Búsqueda online + referência IBPT (em paralelo) ---
  await actualizarEtapa('Consultando legislação aplicable...', 40);
  const cnaeStr = empresa.cnae || servico;
  const pregunta = `${cnaeStr} ${servico} retenção ISS ${cidade} ${uf} LC 116 legislação`;
  const codigoIbpt = correlacion.lc116 || itemListaLc116 || codigoServicoNfse;
  const [resultadosBusca, resultadoIbpt] = await Promise.all([
    buscarOnline(pregunta, env),
    consultarAliquotaServico(cnpjLimpio, codigoIbpt, uf, servico, valor, config, env),
  ]);
  const buscaFormatada = formatearBuscaParaLlm(resultadosBusca);
  const ibptFormatado = formatarIbptParaLlm(resultadoIbpt);

  // Cadastro do tomador (quando o CNPJ dele consta na nota): alimenta a
  // seção "Dados do Tomador" do relatório. Falha é silenciosa.
  let tomadorCadastro: { razao_social: string; endereco: string; cep: string; municipio: string; uf: string; situacao: string } | null = null;
  const cnpjTomadorLimpo = cnpjTomador.replace(/\D/g, '');
  if (cnpjTomadorLimpo.length === 14 && cnpjTomadorLimpo !== cnpjLimpio) {
    try {
      const cadastroTomador = await consultarCnpj(cnpjTomadorLimpo, config.minhaReceitaUrl);
      if (cadastroTomador.razao_social && !(cadastroTomador.situacao || '').startsWith('Erro')) {
        tomadorCadastro = {
          razao_social: cadastroTomador.razao_social,
          endereco: cadastroTomador.endereco || '',
          cep: cadastroTomador.cep || '',
          municipio: cadastroTomador.municipio || '',
          uf: cadastroTomador.uf || '',
          situacao: cadastroTomador.situacao || '',
        };
      } else {
        const fallbackTomador = await consultarCnpjFallback(cnpjTomadorLimpo);
        if (fallbackTomador.razao_social) {
          tomadorCadastro = {
            razao_social: fallbackTomador.razao_social,
            endereco: fallbackTomador.endereco || '',
            cep: fallbackTomador.cep || '',
            municipio: fallbackTomador.municipio || '',
            uf: fallbackTomador.uf || '',
            situacao: fallbackTomador.situacao || '',
          };
        }
      }
    } catch (e) {
      console.error('[Tomador] Falha ao consultar cadastro:', e);
    }
  }

  // --- FASE 4: Clasificación fiscal ---
  await actualizarEtapa('Calculando retenções e tributos...', 60);
  const lc116Codigo = correlacion.lc116;
  const clasificacionFiscal = formatearClasificacionParaLlm({
    lc116Codigo,
    simplesNacional: empresa.simples_nacional,
    ciudadServicio: cidade,
    ufServicio: uf,
    ciudadPrestador: empresa.municipio,
    cnpjTomador,
    valorServicio: valor,
    cnaeServicio: empresa.cnae_codigo || empresa.cnae,
    descripcionServicio: `${servico} ${servicoDescricao}`.trim(),
    prestadorEsMei: empresa.mei,
    regimeIncerto: empresa.regime_incerto,
  });

  const contexto = {
    empresa,
    nfse: {
      numero: numeroNfse,
      data_emissao: dataEmissao,
      cnpj_prestador: cnpjLimpio,
      cnpj_tomador: cnpjTomador,
      tomador_cadastro: tomadorCadastro,
      codigo_servico: codigoServicoNfse,
      item_lista_lc116: itemListaLc116,
      descricao_servico: servico,
      detalhamento_servico: servicoDescricao,
      valor_bruto: valor,
      valor_liquido: valorLiquido,
      iss_retencao_declarada: retencaoIssNfse,
      simples_nacional_declarado: simplesNacionalNfse,
      mei_declarado: meiNfse,
    },
    origem_dados: origemDados,
    regime_tributario_incerto: empresa.regime_incerto,
    layout_nota: layoutNacional ? 'nacional' : 'antigo',
    revisao_humana: 'confirmada',
    correlacion_formatada: correlacionFormatada,
    cnae_codigo: empresa.cnae_codigo,
    cnae_descricao: empresa.cnae_descricao,
    cnaes_secundarios: empresa.cnaes_secundarios,
    valor,
    cidade,
    uf,
    busca_formatada: buscaFormatada,
    referencia_ibpt: ibptFormatado,
    clasificacion_fiscal: clasificacionFiscal,
  };

  // Processa em background (não bloqueia a resposta)
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await actualizarEtapa('Gerando relatório completo...', 80);
        const relatorio = await generarAnalisis(contexto, config, env.OPENROUTER_API_KEY || '');

        // Normaliza encoding (corrige caracteres corrompidos)
        const relatorioNormalizado = normalizarEncoding(relatorio);

        // Codifica em Base64 para proteger contra corrupção do Durable Object
        const relatorioBase64 = codificarBase64(relatorioNormalizado);

        // Guarda em D1
        if (env.DB) {
          await salvarAnalise(env.DB, {
            cnpj: cnpjLimpio,
            servico,
            valor,
            cidade,
            uf,
            resultado: relatorioNormalizado,
          });
        }

        await doObj.fetch(`https://tarea/${id}/actualizar`, {
          method: 'POST',
          body: JSON.stringify({ status: 'concluido', progreso: 100, etapa_actual: 'Análise concluída.', inicio_em: inicioEm, relatorio_completo: relatorioBase64 }),
        });
      } catch (e) {
        await doObj.fetch(`https://tarea/${id}/actualizar`, {
          method: 'POST',
          body: JSON.stringify({ status: 'error', error: e instanceof Error ? e.message : 'Erro desconhecido' }),
        });
      }
    })()
  );

  return c.json({
    status: 'procesando',
    resumo: '',
    dados_extraidos: { task_id: taskId, cnpj: cnpjLimpio, servico, cidade },
  });
}

// Análise de NFSe
app.post('/api/analisar', async (c) => {
  const env = c.env;
  const config = getConfig(env);

  try {
    const form = await c.req.formData();
    const cnpjForm = form.get('cnpj')?.toString() || '';
    const servicoForm = form.get('servico')?.toString() || '';
    const servicoDescricaoForm = form.get('servico_descricao')?.toString() || '';
    const cnpjTomadorForm = form.get('cnpj_tomador')?.toString() || '';
    const codigoServicoForm = form.get('codigo_servico_nfse')?.toString() || '';
    const itemListaLc116Form = form.get('item_lista_lc116')?.toString() || '';
    const valorForm = form.get('valor')?.toString() || '';
    const valorLiquidoForm = form.get('valor_liquido')?.toString() || '';
    const issRetencaoForm = form.get('iss_retencao')?.toString() || '';
    const numeroNfseForm = form.get('numero_nfse')?.toString() || '';
    const dataEmissaoForm = form.get('data_emissao')?.toString() || '';
    const simplesNacionalNfseForm = form.get('simples_nacional_nfse')?.toString() || '';
    const meiNfseForm = form.get('mei_nfse')?.toString() === 'true';
    const cidadeForm = form.get('cidade')?.toString() || '';
    const ufForm = form.get('uf')?.toString() || '';
    const mensajeForm = form.get('mensaje')?.toString() || '';
    const archivo = form.get('archivo');
    const dadosConfirmados = form.get('confirmar_dados')?.toString() === 'true';

    // --- FASE 1: Extraer datos ---
    let datosExtraidos: Record<string, unknown> = {};
    let resultadoOcr: Awaited<ReturnType<typeof extraerDatosNfse>> | null = null;
    // Texto nativo extraído do PDF (declarado no escopo do handler para ser
    // reaproveitado na detecção de layout do caminho confirmado).
    let textoPdfExtraido: string | undefined;
    // Cruzamento com o emissor confirmado na revisão (para origem_dados do relatório).
    let cruzamentoConfirmado: { sugestoes?: Array<{ campo: string; confianca: 'forte' | 'fraca' }> } | null = null;

    if (archivo && archivo instanceof File) {
      const extension = archivo.name.includes('.')
        ? archivo.name.split('.').pop()!.toLowerCase()
        : 'png';
      if (!['png', 'jpg', 'jpeg', 'pdf'].includes(extension)) {
        return c.json({ status: 'error', error: 'Formato não suportado. Envie uma NFSe em PNG, JPG ou PDF.' }, 415);
      }
      if (archivo.size === 0 || archivo.size > config.maxFileSizeMb * 1024 * 1024) {
        return c.json({ status: 'error', error: `Arquivo vazio ou muito grande. Máximo: ${config.maxFileSizeMb}MB` }, 413);
      }
      const bytes = new Uint8Array(await archivo.arrayBuffer());
      if (!arquivoCorrespondeExtensao(bytes, extension)) {
        return c.json({ status: 'error', error: 'O conteúdo do arquivo não corresponde à extensão. Envie um PDF, PNG ou JPG válido.' }, 415);
      }

      if (dadosConfirmados) {
        datosExtraidos = {
          cnpj: cnpjForm,
          cnpj_tomador: cnpjTomadorForm,
          servico: servicoForm,
          servico_descricao: servicoDescricaoForm,
          codigo_servico_nfse: codigoServicoForm,
          item_lista_lc116: itemListaLc116Form,
          valor: parseValorMonetario(valorForm),
          valor_liquido: valorLiquidoForm ? parseValorMonetario(valorLiquidoForm) : undefined,
          iss_retencao: issRetencaoForm,
          numero_nfse: numeroNfseForm,
          data_emissao: dataEmissaoForm,
          simples_nacional_nfse: simplesNacionalNfseForm,
          mei_nfse: meiNfseForm,
          cidade: cidadeForm,
          uf: ufForm,
          confianza_ocr: 0,
          campos_divergentes_ocr: [],
          erros_ocr: [],
        };
      } else {
        // Convierte a base64
        let binary = '';
        for (const byte of bytes) {
          binary += String.fromCharCode(byte);
        }
        const base64 = btoa(binary);

        // Se for PDF, extrai texto para usar como evidência adicional.
        if (extension === 'pdf') {
          try {
            const { extrairTextoPdf } = await import('./pdf');
            textoPdfExtraido = await extrairTextoPdf(bytes);
          } catch (e) {
            console.error('[PDF] Erro ao extrair texto:', e);
          }
        }

        // O LLM multimodal do OpenRouter faz o OCR de imagens e PDFs digitalizados.
        resultadoOcr = await extraerDatosNfse(base64, extension, config, env.OPENROUTER_API_KEY || '', textoPdfExtraido);
        if (!env.OPENROUTER_API_KEY && !textoPdfExtraido?.trim()) {
          return c.json({
            status: 'error',
            error: 'A extração não encontrou texto no documento. Configure a chave OpenRouter para habilitar OCR de imagens e PDFs digitalizados.',
            erros_ocr: resultadoOcr.erros,
          }, 422);
        }
        datosExtraidos = resultadoOcr.dados as unknown as Record<string, unknown>;
      }
    } else if (mensajeForm && !cnpjForm && !servicoForm && !valorForm && !cidadeForm) {
      const datos = await extraerDatosTexto(mensajeForm, config, env.OPENROUTER_API_KEY || '');
      datosExtraidos = datos as unknown as Record<string, unknown>;
    }

    // Mezcla datos
    const cnpj = cnpjForm || String(datosExtraidos.cnpj || '');
    const servico = servicoForm || String(datosExtraidos.servico || '');
    const servicoDescricao = servicoDescricaoForm || String(datosExtraidos.servico_descricao || '');
    const valor = valorForm ? parseValorMonetario(valorForm) : Number(datosExtraidos.valor || 0);
    const cidade = cidadeForm || String(datosExtraidos.cidade || '');
    const uf = ufForm || String(datosExtraidos.uf || '');
    const cnpjTomador = cnpjTomadorForm || String(datosExtraidos.cnpj_tomador || '');
    const codigoServicoNfse = codigoServicoForm || String(datosExtraidos.codigo_servico_nfse || '');
    const itemListaLc116 = itemListaLc116Form || String(datosExtraidos.item_lista_lc116 || '');
    const valorLiquido = valorLiquidoForm ? parseValorMonetario(valorLiquidoForm) : typeof datosExtraidos.valor_liquido === 'number' ? datosExtraidos.valor_liquido : undefined;
    const retencaoIssNfse = issRetencaoForm || String(datosExtraidos.iss_retencao || '');
    const numeroNfse = numeroNfseForm || String(datosExtraidos.numero_nfse || '');
    const dataEmissao = dataEmissaoForm || String(datosExtraidos.data_emissao || '');
    const simplesNacionalNfse = simplesNacionalNfseForm || String(datosExtraidos.simples_nacional_nfse || '');
    const meiNfse = meiNfseForm || datosExtraidos.mei_nfse === true;

    // Se a revisão veio de um cruzamento com o emissor, registra para o relatório.
    try {
      const cruzamentoForm = form.get('cruzamento_emissor');
      if (cruzamentoForm) {
        const parsed = JSON.parse(cruzamentoForm.toString()) as { sugestoes?: Array<{ campo: string; confianca: 'forte' | 'fraca' }> };
        if (parsed && Array.isArray(parsed.sugestoes)) cruzamentoConfirmado = parsed;
      }
    } catch {
      // payload inválido: ignora, origem fica como usuário/OCR
    }

    const divergenciasCriticas = resultadoOcr?.campos_divergentes.filter((campo) => {
      if (campo === 'cnpj') return !cnpjForm;
      if (campo === 'servico') return !servicoForm;
      if (campo === 'valor') return !valorForm;
      if (campo === 'cidade') return !cidadeForm;
      if (campo === 'uf') return !form.get('uf');
      return false;
    }) || [];

    if (archivo instanceof File && dadosConfirmados) {
      const camposInvalidos = [cnpjTomador && !validarCnpj(cnpjTomador), valorLiquido !== undefined && valorLiquido < 0]
        .some(Boolean);
      if (camposInvalidos) {
        return c.json({ status: 'error', error: 'Os dados fiscais complementares incluem CNPJ do tomador inválido ou valor líquido negativo. Confira a NFSe.' }, 422);
      }
    }

    // Anexo: política de revisão por layout e confiança.
    // - Layout nacional (ambiente NFS-e nacional) + confiança >= Alta (0,7)
    //   + zero divergências → revisão DISPENSADA: análise inicia direto.
    // - Layout antigo de prefeitura → revisão OBRIGATÓRIA sempre (sem timer,
    //   sem auto-confirmação), mesmo com confiança alta.
    // - Layout nacional com confiança baixa/divergências → revisão obrigatória.
    if (archivo instanceof File && !dadosConfirmados) {
      const textoLayout = resultadoOcr?.texto_ocr || textoPdfExtraido || '';
      const layoutNacional = /c[oó]digo\s+de\s+tributa[cç][aã]o\s+nacional|local\s+da\s+presta[cç][aã]o\s*\/\s*sigla\s+uf|\b\d{50}\b|nfs?-?e\s+nacional|receita\s+federal\s+do\s+brasil/i.test(textoLayout);
      const confiancaAlta = (resultadoOcr?.confianza ?? 0) >= 0.7;
      const semDivergencias = (resultadoOcr?.campos_divergentes ?? []).length === 0;
      const politicaRevisao = layoutNacional && confiancaAlta && semDivergencias
        ? 'dispensada'
        : 'obrigatoria';

      // Cruzamento com o emissor (Geranet): só quando o OCR tem divergências
      // ou confiança baixa. Falha é silenciosa — nunca bloqueia o fluxo.
      let cruzamento: Awaited<ReturnType<typeof cruzarComEmissor>> | null = null;
      try {
        const cnpjCruzamento = String(datosExtraidos.cnpj || '').replace(/\D/g, '');
        if (deveCruzarComEmissor(resultadoOcr?.campos_divergentes || [], resultadoOcr?.confianza ?? 0, {
          cnpj: cnpjCruzamento,
          numero_nfse: String(datosExtraidos.numero_nfse || ''),
          valor: Number(datosExtraidos.valor || 0),
          data_emissao: String(datosExtraidos.data_emissao || ''),
          cnpj_tomador: String(datosExtraidos.cnpj_tomador || ''),
        })) {
          cruzamento = await cruzarComEmissor({
            cnpj: cnpjCruzamento,
            numero_nfse: String(datosExtraidos.numero_nfse || ''),
            valor: Number(datosExtraidos.valor || 0),
            data_emissao: String(datosExtraidos.data_emissao || ''),
            cnpj_tomador: String(datosExtraidos.cnpj_tomador || ''),
          }, env);
        }
      } catch (e) {
        console.error('[Cruzamento emissor] falhou:', e);
      }

      // Revisão dispensada: valida os mínimos e segue direto para a análise
      // com confirmação implícita do OCR. Qualquer falha cai no modal.
      if (politicaRevisao === 'dispensada') {
        const cnpjDispensa = String(datosExtraidos.cnpj || '').replace(/\D/g, '');
        const validoDispensa =
          validarCnpj(cnpjDispensa) &&
          validarUf(String(datosExtraidos.uf || '')) &&
          Number(datosExtraidos.valor || 0) > 0 &&
          String(datosExtraidos.servico || '').trim().length >= 3 &&
          String(datosExtraidos.cidade || '').trim().length >= 2;
        if (validoDispensa) {
          // Confirmação implícita do OCR: monta o payload confirmado e usa o
          // MESMO fluxo da confirmação humana (processarAnaliseConfirmada).
          const formDispensa = new FormData();
          const d = datosExtraidos as Record<string, unknown>;
          formDispensa.set('cnpj', String(d.cnpj || '').replace(/\D/g, ''));
          formDispensa.set('servico', String(d.servico || ''));
          formDispensa.set('valor', String(d.valor ?? ''));
          formDispensa.set('cidade', String(d.cidade || ''));
          formDispensa.set('uf', String(d.uf || ''));
          if (d.cnpj_tomador) formDispensa.set('cnpj_tomador', String(d.cnpj_tomador));
          if (d.servico_descricao) formDispensa.set('servico_descricao', String(d.servico_descricao));
          if (d.codigo_servico_nfse) formDispensa.set('codigo_servico_nfse', String(d.codigo_servico_nfse));
          if (d.item_lista_lc116) formDispensa.set('item_lista_lc116', String(d.item_lista_lc116));
          if (d.valor_liquido !== undefined && d.valor_liquido !== null) formDispensa.set('valor_liquido', String(d.valor_liquido));
          if (d.iss_retencao) formDispensa.set('iss_retencao', String(d.iss_retencao));
          if (d.numero_nfse) formDispensa.set('numero_nfse', String(d.numero_nfse));
          if (d.data_emissao) formDispensa.set('data_emissao', String(d.data_emissao));
          if (d.simples_nacional_nfse) formDispensa.set('simples_nacional_nfse', String(d.simples_nacional_nfse));
          if (d.mei_nfse === true) formDispensa.set('mei_nfse', 'true');
          if (cruzamento) {
            formDispensa.set('cruzamento_emissor', JSON.stringify({
              status: cruzamento.status,
              mensagem: cruzamento.mensagem || '',
              sugestoes: cruzamento.sugestoes,
              divergencias_resolvidas: cruzamento.divergencias_resolvidas,
            }));
          }
          return processarAnaliseConfirmada(c, env, config, formDispensa, archivo, cruzamento, textoLayout, layoutNacional);
        }
      }

      return c.json({
        status: 'revisao_necessaria',
        mensagem: layoutNacional
          ? 'A leitura automática precisa da sua confirmação antes de iniciar a análise fiscal.'
          : 'Nota de prefeitura (layout antigo): a análise fiscal só inicia após a sua confirmação dos dados extraídos.',
        dados_extraidos: datosExtraidos,
        confiança_ocr: resultadoOcr?.confianza || 0,
        candidatos_ocr: resultadoOcr?.candidatos || {},
        candidatos: resultadoOcr?.candidatos || {},
        texto_ocr: resultadoOcr?.texto_ocr || '',
        metodo_ocr: resultadoOcr?.metodo || '',
        campos_divergentes: resultadoOcr?.campos_divergentes || [],
        erros_ocr: resultadoOcr?.erros || [],
        layout: layoutNacional ? 'nacional' : 'antigo',
        politica_revisao: politicaRevisao,
        cruzamento_emissor: cruzamento ? {
          status: cruzamento.status,
          mensagem: cruzamento.mensagem || '',
          sugestoes: cruzamento.sugestoes,
          divergencias_resolvidas: cruzamento.divergencias_resolvidas,
          nota: cruzamento.nota ? {
            numero: cruzamento.nota.numero_nota,
            chave: cruzamento.nota.chave,
            situacao: cruzamento.nota.situacion,
            data: cruzamento.nota.data_emision,
            valor: cruzamento.nota.valor,
            tomador: cruzamento.nota.tomador_nombre,
          } : null,
        } : null,
      });
    }

    // --- Caminho confirmado (humano no modal ou formulário da sidebar) ---
    // Toda a lógica de validação e execução vive em processarAnaliseConfirmada.
    let cruzamentoConfirmadoForm: CruzamentoConfirmado | null = null;
    try {
      const cruzamentoForm = form.get('cruzamento_emissor');
      if (cruzamentoForm) {
        const parsed = JSON.parse(cruzamentoForm.toString()) as CruzamentoConfirmado | null;
        if (parsed && Array.isArray(parsed.sugestoes)) cruzamentoConfirmadoForm = parsed;
      }
    } catch {
      // payload inválido: ignora
    }
    // O fluxo confirmado lê os dados do formulário. Garante que a extração por
    // texto (sem arquivo) e os valores mesclados cheguem aqui, em vez de apenas
    // os campos enviados originalmente pelo cliente.
    form.set('cnpj', cnpj.replace(/\D/g, ''));
    form.set('servico', servico);
    if (servicoDescricao) form.set('servico_descricao', servicoDescricao);
    if (cnpjTomador) form.set('cnpj_tomador', cnpjTomador);
    if (codigoServicoNfse) form.set('codigo_servico_nfse', codigoServicoNfse);
    if (itemListaLc116) form.set('item_lista_lc116', itemListaLc116);
    if (valor > 0) form.set('valor', String(valor));
    if (valorLiquido !== undefined) form.set('valor_liquido', String(valorLiquido));
    if (retencaoIssNfse) form.set('iss_retencao', retencaoIssNfse);
    if (numeroNfse) form.set('numero_nfse', numeroNfse);
    if (dataEmissao) form.set('data_emissao', dataEmissao);
    if (simplesNacionalNfse) form.set('simples_nacional_nfse', simplesNacionalNfse);
    form.set('mei_nfse', String(meiNfse));
    if (cidade) form.set('cidade', cidade);
    if (uf) form.set('uf', uf);

    const textoLayoutConfirmado = resultadoOcr?.texto_ocr || textoPdfExtraido || mensajeForm || '';
    const layoutNacionalConfirmado = /c[oó]digo\s+de\s+tributa[cç][aã]o\s+nacional|local\s+da\s+presta[cç][aã]o\s*\/\s*sigla\s+uf|\b\d{50}\b|nfs?-?e\s+nacional|receita\s+federal\s+do\s+brasil/i.test(textoLayoutConfirmado);
    return processarAnaliseConfirmada(c, env, config, form, archivo instanceof File ? archivo : null, cruzamentoConfirmadoForm, textoLayoutConfirmado, layoutNacionalConfirmado);
  } catch (e) {
    return c.json({ status: 'error', error: `Erro interno: ${e instanceof Error ? e.message : 'desconhecido'}` });
  }
});

// Status de análise
app.get('/api/analisar/status/:taskId', async (c) => {
  const taskId = c.req.param('taskId');
  const id = c.env.DB ? `${taskId}` : taskId;

  try {
    const doId = c.env.TAREA_ANALISIS.idFromName(id);
    const doObj = c.env.TAREA_ANALISIS.get(doId);
    const res = await doObj.fetch(`https://tarea/${id}/status`);
    const tarea = await res.json() as any;

    // Decodifica el relatório de Base64 (protegido contra corrupción del DO)
    if (tarea.relatorio_completo) {
      tarea.relatorio_completo = decodificarBase64(tarea.relatorio_completo);
    }
    if (tarea.etapa_actual) {
      tarea.etapa_actual = normalizarEncoding(tarea.etapa_actual);
    }

    return c.json(tarea);
  } catch {
    return c.json({ status: 'error', error: 'Análise não encontrada.' }, 404);
  }
});

// Extraer datos de archivo (solo OCR)
app.post('/api/extrair', async (c) => {
  const env = c.env;
  const config = getConfig(env);

  try {
    const form = await c.req.formData();
    const archivo = form.get('archivo');

    if (!archivo || !(archivo instanceof File)) {
      return c.json({ status: 'error', error: 'Nenhum arquivo enviado.' }, 400);
    }

    const bytes = new Uint8Array(await archivo.arrayBuffer());
    if (bytes.length > config.maxFileSizeMb * 1024 * 1024) {
      return c.json({ status: 'error', error: `Arquivo muito grande. Máximo: ${config.maxFileSizeMb}MB` }, 413);
    }

    const extension = archivo.name.includes('.')
      ? archivo.name.split('.').pop()!.toLowerCase()
      : 'png';
    if (!['png', 'jpg', 'jpeg', 'pdf'].includes(extension)) {
      return c.json({ status: 'error', error: 'Formato não suportado. Envie PNG, JPG ou PDF.' }, 415);
    }
    if (!arquivoCorrespondeExtensao(bytes, extension)) {
      return c.json({ status: 'error', error: 'O conteúdo do arquivo não corresponde à extensão informada.' }, 415);
    }

    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    const base64 = btoa(binary);

    let textoPdf: string | undefined;
    if (extension === 'pdf') {
      try {
        const { extrairTextoPdf } = await import('./pdf');
        textoPdf = await extrairTextoPdf(bytes);
      } catch (e) {
        console.error('[PDF] Erro ao extrair texto no endpoint OCR:', e);
      }
    }
    if (!textoPdf?.trim() && !env.OPENROUTER_API_KEY) {
      return c.json({ status: 'error', error: 'Não foi possível extrair texto do documento e o OCR multimodal não está configurado. Configure a chave OpenRouter.' }, 422);
    }
    const resultado = await extraerDatosNfse(base64, extension, config, env.OPENROUTER_API_KEY || '', textoPdf);
    return c.json({
      status: 'sucesso',
      requer_conferencia_humana: true,
      dados: resultado.dados,
      confianza: resultado.confianza,
      campos_divergentes: resultado.campos_divergentes,
      erros: resultado.erros,
      candidatos: resultado.candidatos,
      texto_ocr: resultado.texto_ocr || '',
      metodo_ocr: resultado.metodo,
    });
  } catch (e) {
    return c.json({ status: 'error', error: `Erro interno: ${e instanceof Error ? e.message : 'desconhecido'}` });
  }
});

// Histórico
app.get('/api/historico', async (c) => {
  if (!c.env.DB) return c.json({ status: 'sucesso', analises: [] });
  const limite = parseInt(c.req.query('limite') || '20', 10);
  const analises = await listarAnalises(c.env.DB, limite);
  return c.json({
    status: 'sucesso',
    analises: analises.map((a) => ({
      id: a.id,
      cnpj: a.cnpj,
      servico: a.servico,
      valor: a.valor,
      cidade: a.cidade,
      uf: a.uf,
      criado_em: a.criado_em,
    })),
  });
});

// Detalhe de análise
app.get('/api/historico/:analiseId', async (c) => {
  if (!c.env.DB) return c.json({ status: 'error', error: 'Base de datos no configurada' }, 500);
  const analiseId = parseInt(c.req.param('analiseId'), 10);
  const analise = await buscarAnalisePorId(c.env.DB, analiseId);
  if (!analise) return c.json({ status: 'error', error: 'Análise não encontrada.' }, 404);
  return c.json({ status: 'sucesso', analise });
});

// Geranet
app.post('/api/geranet/consultar-notas', async (c) => {
  const body = await c.req.json();
  const resultado = await consultarNotas(body, c.env);
  return c.json(resultado);
});

// Diagnóstico
app.get('/api/diagnostico', (c) => {
  const env = c.env;
  const apis: Record<string, { nome: string; status: string; detalhe: string }> = {
    backend: { nome: 'Backend Wiserule', status: 'online', detalhe: 'Servidor em execução' },
    openrouter: {
      nome: 'OpenRouter (LLM)',
      status: env.OPENROUTER_API_KEY ? 'online' : 'no_configurada',
      detalhe: env.OPENROUTER_API_KEY ? 'Configurada' : 'OPENROUTER_API_KEY não configurada',
    },
    minhareceita: { nome: 'MinhaReceita (CNPJ)', status: 'online', detalhe: 'API pública' },
    tavily: {
      nome: 'Tavily (Busca)',
      status: env.TAVILY_API_KEY ? 'online' : 'no_configurada',
      detalhe: env.TAVILY_API_KEY ? 'Configurada' : 'TAVILY_API_KEY não configurada',
    },
    geranet: {
      nome: 'Geranet (NFSe)',
      status: env.GERANET_API_KEY ? 'online' : 'no_configurada',
      detalhe: env.GERANET_API_KEY ? 'Configurada' : 'GERANET_API_KEY não configurada',
    },
    d1: {
      nome: 'Cloudflare D1 (Base)',
      status: env.DB ? 'online' : 'no_configurada',
      detalhe: env.DB ? 'Conectado' : 'D1 não configurado',
    },
  };

  const resumo = { total: 0, online: 0, offline: 0, error: 0, no_configurada: 0 };
  for (const api of Object.values(apis)) {
    resumo.total++;
    if (api.status === 'online') resumo.online++;
    else if (api.status === 'no_configurada') resumo.no_configurada++;
    else if (api.status === 'error') resumo.error++;
    else resumo.offline++;
  }

  return c.json({
    timestamp: new Date().toISOString(),
    app: env.APP_NAME || 'Wiserule',
    apis,
    resumo,
  });
});

export default app;
// Trigger redeploy to pick up secrets
