# Wiserule - Análise Fiscal Inteligente

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Wiserule** é um aplicativo web em formato de chat inteligente (estilo ChatGPT) que analisa Notas Fiscais de Serviço eletrônicas (NFSe). O usuário informa CNPJ, descrição do serviço, valor e município — ou simplesmente anexa a imagem/PDF da nota — e recebe um relatório técnico-jurídico completo sobre retenções fiscais, enquadramento da empresa e legislação aplicável.

---

## 🚀 Funcionalidades

- ✅ **Chat conversacional** estilo ChatGPT
- ✅ **Consulta automática de CNPJ** via MinhaReceita.org (com fallback BrasilAPI)
- ✅ **Correlação de serviços** com LC 116/2003, NBS, CNAE e CSN via LegisWeb
- ✅ **Busca online** sobre retenções e legislação via Tavily (fallback Brave Search)
- ✅ **OCR de NFSe** em imagens e PDFs via LLM multimodal (OpenRouter)
- ✅ **Relatório completo** com dados da empresa, enquadramento, retenções e base legal
- ✅ **Histórico de análises** persistido em banco de dados
- ✅ **Interface responsiva** com Next.js + Tailwind CSS

---

## 🧠 Arquitetura

> **Nota:** o deploy atual usa **Cloudflare Worker + D1 + Durable Objects** (`worker/`) e frontend Next.js estático no **Cloudflare Pages**. O diagrama e a lista de APIs abaixo descrevem o backend Python legado (`backend/`), mantido como referência.

```
[Usuário] → Chat (Next.js + Tailwind)
                ↓ HTTP/JSON
           [FastAPI Backend]
                ↓
    ┌───────────┼───────────┐
    ↓           ↓           ↓
MinhaReceita  LegisWeb   Tavily/Brave
    ↓           ↓           ↓
    └───────────┼───────────┘
                ↓
          [OpenRouter LLM]
           - OCR (imagem/PDF)
           - Relatório final
```

---

## 📋 Pré-requisitos

- **Python 3.11+**
- **Node.js 20+**
- **Chaves de API** (ver seção abaixo)

---

## 🔑 APIs Necessárias

| API | Obrigatória? | Custo | Para quê? |
|---|---|---|---|
| [OpenRouter](https://openrouter.ai/) | ✅ Sim | R$ 10-50/mês | LLM + OCR |
| [LegisWeb](https://www.legisweb.com.br/) | ✅ Sim | R$ 49-99/mês | Correlação de serviços |
| [Tavily](https://tavily.com/) | ❌ Opcional | Grátis (1.000/mês) | Busca online |
| [Brave Search](https://brave.com/search/api/) | ❌ Opcional | Grátis (2.000/mês) | Fallback de busca |
| MinhaReceita.org | ✅ Grátis | R$ 0 | Consulta CNPJ |

---

## 🛠️ Instalação e Execução

### Login e gerenciamento de acessos (Cloudflare Worker + D1)

1. Aplique a migração de usuários no banco D1 de produção:

  ```bash
  cd worker
  npm run db:migrate:auth:remote
  ```

Se o login já estiver em uso, aplique também as migrações da central de notificações e do controle de inatividade:

   ```bash
   npm run db:migrate:notifications:remote
   npm run db:migrate:session-idle:remote
  ```

2. Configure um segredo temporário e exclusivo para provisionar o primeiro administrador:

  ```bash
  npx wrangler secret put AUTH_BOOTSTRAP_SECRET
  ```

3. Publique o Worker e abra o Wiserule. Na tela de login, use **Configurar primeira conta administrativa**. Informe o segredo, nome, e-mail e uma senha com pelo menos 6 caracteres. A inicialização só funciona quando ainda não há administrador.
4. Após criar a conta inicial, remova o segredo de provisionamento:

  ```bash
  npx wrangler secret delete AUTH_BOOTSTRAP_SECRET
  ```

Não há autoatendimento de acesso. As contas são criadas por um administrador em **Gerenciar usuários**, que também pode editar nome/e-mail/senha/papel, ativar, desativar e excluir usuários. As rotas de administração são `GET/POST /api/usuarios` e `PATCH/DELETE /api/usuarios/:id` (somente administradores). O rodapé da barra lateral apresenta perfil e notificações; o histórico guarda decisões de acesso e erros de servidor por usuário, com indicador de não lidas. As sessões usam cookies `HttpOnly`, `Secure` e `SameSite=None`; as senhas são armazenadas com PBKDF2-SHA-256 e sal aleatório. A sessão expira após **10 minutos de inatividade** (renovada por ações do usuário, não pelo polling de notificações) ou 30 dias desde o login; ao expirar, o app volta automaticamente à tela de login. A Pages Function `frontend/functions/api/[[path]].ts` encaminha `/api/*` ao Worker e mantém as respostas, inclusive os cookies de sessão, no domínio do Pages. No Cloudflare Pages, configure a pasta `frontend` como diretório raiz, `npm run build` como comando de compilação e `out` como diretório de saída. Para desenvolvimento local, configure `NEXT_PUBLIC_API_URL` apontando para o Worker, habilite `http://localhost:3000` em `CORS_ORIGINS`, configure `AUTH_BOOTSTRAP_SECRET` como segredo local do Wrangler e aplique as migrações ao banco local.

### 1. Clone o repositório

```bash
git clone https://github.com/seu-usuario/agente-nfse.git
cd agente-nfse
```

### 2. Configure as variáveis de ambiente

```bash
cp backend/.env.example backend/.env
# Edite o arquivo .env com suas chaves
```

### 3. Backend (FastAPI)

```bash
cd backend
python -m venv venv
source venv/bin/activate  # Linux/Mac
# venv\Scripts\activate   # Windows

pip install -r requirements.txt
uvicorn main:app --reload
```

O backend estará em `http://localhost:8000`.

### 4. Frontend (Next.js)

```bash
cd frontend
npm install
npm run dev
```

O frontend estará em `http://localhost:3000`.

### 5. Ou use Docker

```bash
# Configure o .env com as chaves
docker-compose up -d
```

Acesse: `http://localhost:3000`

---

## 📡 Endpoints da API

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/health` | Status do servidor |
| `POST` | `/analisar` | Análise completa de NFSe |
| `POST` | `/extrair` | Apenas OCR de imagem/PDF |
| `GET` | `/historico` | Lista análises anteriores |
| `GET` | `/historico/{id}` | Detalhe de uma análise |

### Exemplo: POST /analisar

```bash
curl -X POST http://localhost:8000/analisar \
  -F "cnpj=07121135000316" \
  -F "servico=Desenvolvimento de software" \
  -F "valor=5000.00" \
  -F "cidade=Campo Grande" \
  -F "uf=MS"
```

---

## 💻 Estrutura do Projeto

```
agente-nfse/
├── backend/
│   ├── main.py              # FastAPI endpoints
│   ├── config.py            # Configurações centralizadas
│   ├── models.py            # Modelos Pydantic
│   ├── cnpj.py              # Consulta MinhaReceita
│   ├── legisweb.py          # Correlação LegisWeb
│   ├── busca_online.py      # Tavily + Brave fallback
│   ├── agente_llm.py        # OpenRouter (OCR + análise)
│   ├── database.py          # SQLite/PostgreSQL
│   ├── .env.example
│   └── requirements.txt
├── frontend/
│   ├── src/
│   │   ├── app/
│   │   │   ├── layout.tsx
│   │   │   ├── page.tsx
│   │   │   └── globals.css
│   │   └── components/
│   │       ├── ChatMessage.tsx
│   │       ├── ChatInput.tsx
│   │       └── Sidebar.tsx
│   ├── package.json
│   ├── next.config.js
│   ├── tailwind.config.js
│   └── tsconfig.json
├── docker-compose.yml
├── Dockerfile
└── README.md
```

---

## ⚖️ Regras de Negócio Implementadas

| Condição | Regra |
|---|---|
| `opcao_pelo_mei == true` | Empresa é **MEI** |
| `opcao_pelo_simples == true` | **Simples Nacional** |
| Ambos false | Lucro Presumido/Real |
| SN ou MEI | **Não retém** IRRF, CSLL, COFINS, PIS (LC 123/2006, art. 13) |
| ISS | Regra municipal (LegisWeb) |
| Cidade não encontrada | Alerta no relatório |

---

## 📊 Custo Mensal Estimado

| Item | Custo |
|---|---|
| MinhaReceita.org | R$ 0 |
| LegisWeb | R$ 49-99 |
| OpenRouter | R$ 10-50 |
| Tavily | R$ 0 |
| Infraestrutura | R$ 0-20 |
| **Total** | **R$ 60-170/mês** |

---

## 🧪 Testes

```bash
# Backend
cd backend
python -m pytest

# Frontend
cd frontend
npm run lint
```

---

## 🚢 Deploy

### Opção 1: Docker (recomendado)

```bash
docker-compose up -d
```

### Opção 2: Render / Railway

1. Conecte o repositório GitHub
2. Defina as variáveis de ambiente no painel
3. Use o `Dockerfile` fornecido

### Opção 3: Streamlit Cloud (MVP)

Para uma versão simplificada, adapte o frontend para Streamlit.

---

## ⚠️ Aviso Legal

> As informações geradas por este sistema são de **caráter analítico** e não constituem aconselhamento jurídico oficial. Consulte um profissional habilitado (contador ou advogado) para tomada de decisão.

---

## 📄 Licença

MIT

---

## 🤝 Contribuindo

Contribuições são bem-vindas! Sinta-se à vontade para abrir issues ou enviar pull requests.