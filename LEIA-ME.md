# MCP do Google Ads — Morro Alto

Conector do Claude para consultar e editar as contas da MCC da Morro Alto (8182479952) no Google Ads.

Roda no Cloudflare Workers, no plano grátis, sem cartão.

## Ferramentas que o Claude passa a ter

- **listar_contas**: contas da MCC, com ID, moeda e fuso.
- **desempenho**: relatório pronto por conta, campanha, grupo de anúncios, anúncio,
  palavra-chave ou termo de pesquisa, com período, quebra por dia e linha de total.
- **consulta_gaql**: qualquer consulta GAQL de leitura.
- **campos_gaql**: lista os campos disponíveis para montar consultas.
- **historico_alteracoes**: quem mudou o quê na conta nos últimos dias.

## Ferramentas de edição (versão 1.2)

- **alterar_status**: pausa ou ativa campanhas, grupos, anúncios e palavras-chave.
- **alterar_orcamento**: muda o orçamento diário de uma campanha.
- **adicionar_negativas** e **remover_negativas**: negativas na campanha, no grupo ou numa lista compartilhada.
- **adicionar_palavras_chave** e **remover_palavras_chave**: palavras num grupo, com o tipo de correspondência.
- **criar_anuncio** e **editar_anuncio**: anúncios responsivos de pesquisa.
- **criar_campanha_pesquisa**: campanha completa (orçamento, lance, região, idioma, grupos,
  palavras e anúncios). **buscar_localizacao** acha os IDs das regiões.

Regras de segurança:

- Toda alteração gera primeiro uma PRÉVIA, validada pelo Google, sem gravar nada.
  Só é aplicada depois do "ok" de quem está usando.
- Campanhas, grupos e anúncios só são pausados, nunca excluídos (no Google Ads não dá para
  reativar o que foi excluído). Palavras-chave e negativas podem ser removidas.
- Campanhas novas nascem pausadas. Anúncios novos nascem pausados, a menos que se peça ativo.

## Instalar ou atualizar

No Cloud Shell do Google Cloud (ou em qualquer terminal com Node 20+):

```bash
unzip -o google-ads-mcp.zip -d google-ads-mcp
cd google-ads-mcp
bash instalar.sh
```

O script pede:

1. o token da API do Cloudflare (modelo "Edit Cloudflare Workers");
2. o ID e a chave secreta do cliente OAuth do Google;
3. opcionalmente, os e-mails que podem usar o MCP.

No fim ele mostra duas URLs:

- `…/callback`: adicionar no cliente OAuth do Google, em "URIs de redirecionamento autorizados";
- `…/mcp`: usar no Claude, em Configurações › Conectores › Adicionar conector personalizado.

## Atualizar uma instalação existente

Não pergunta nada do Google e mantém os logins:

```bash
export CLOUDFLARE_API_TOKEN='TOKEN'
export CLOUDFLARE_ACCOUNT_ID='ID_DA_CONTA'
cd ~ && Z=$(ls -t ~/google-ads-mcp*.zip | head -1) && unzip -o "$Z" -d ~/google-ads-mcp && bash ~/google-ads-mcp/atualizar.sh
```

## Problemas comuns

- **CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION**: o projeto do Google Cloud só tem acesso de teste
  à API. Peça o acesso Explorer na página da Google Ads API no Console.
- **Pede para conectar de novo toda semana**: a tela de consentimento OAuth está em modo de teste,
  e nesse modo o Google expira o login em 7 dias. Mude para "Em produção".
- **redirect_uri_mismatch** no login: falta a URI `…/callback` no cliente OAuth do Google.
