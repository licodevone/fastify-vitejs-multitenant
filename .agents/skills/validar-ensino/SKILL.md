---
name: validar-ensino
description: "Revisa um fluxo ou mudança do Ensino contra o aceite e executa as verificações locais disponíveis para o comportamento afetado."
---

# Validar um fluxo do Ensino

Leia o `AGENTS.md` e o requisito. Localize os scripts de validação nos manifestos, na documentação ou no CI do projeto. Confirme o diretório de execução e as dependências do comando selecionado. Use dados fictícios e ambientes isolados para testes que alterem estado.

Confira o caminho normal pelo papel esperado e a restrição mais relevante introduzida ou afetada pela mudança. Em avaliações, por exemplo, verifique a visibilidade da nota antes e depois da publicação quando essa regra fizer parte do fluxo. Em fluxos de interface, confira navegação por teclado e recuperação de erros.

Se faltarem aplicação ou scripts, revise os requisitos, a configuração e as referências que existirem. Registre as verificações como pendentes quando dependerem de componentes ausentes. Relate os comandos realmente executados, seus resultados e os achados com evidência.
