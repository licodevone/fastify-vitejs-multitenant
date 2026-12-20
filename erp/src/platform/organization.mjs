export const companies = [
  { id: 'horizonte', name: 'Horizonte Suprimentos S.A.' },
  { id: 'vertice', name: 'Vértice Distribuição S.A.' },
];

export const branches = [
  { id: 'horizonte-sp', companyId: 'horizonte', name: 'Matriz São Paulo', jurisdiction: 'BR-SP' },
  { id: 'horizonte-mg', companyId: 'horizonte', name: 'Filial Minas Gerais', jurisdiction: 'BR-MG' },
  { id: 'vertice-pr', companyId: 'vertice', name: 'Matriz Paraná', jurisdiction: 'BR-PR' },
];

const assignments = [
  { role: 'requester', name: 'Marina Costa' },
  { role: 'approver', name: 'Rafael Lima', approvalLimitMinor: 10_000_000 },
  { role: 'warehouse', name: 'Ana Souza' },
  { role: 'accounts', name: 'Bruno Almeida' },
  { role: 'treasury', name: 'Carla Ribeiro' },
  { role: 'controller', name: 'Daniel Ferreira' },
  { role: 'sales', name: 'Fernanda Santos' },
  { role: 'sales_manager', name: 'Gabriel Moraes' },
  { role: 'billing', name: 'Helena Dias' },
  { role: 'master_data', name: 'Isabela Martins' },
  { role: 'accounting_manager', name: 'João Pereira' },
  { role: 'operations', name: 'Operação técnica' },
  { role: 'manufacturing_planner', name: 'Luísa Ferreira' },
  { role: 'manufacturing_manager', name: 'Mateus Lopes' },
  { role: 'production_operator', name: 'Beatriz Melo' },
  { role: 'quality_inspector', name: 'Paulo Nunes' },
  { role: 'quality_manager', name: 'Patrícia Reis' },
  { role: 'quality_operator', name: 'Rita Marques' },
  { role: 'maintenance_planner', name: 'Sílvia Araújo' },
  { role: 'maintenance_technician', name: 'Tiago Morais' },
  { role: 'project_manager', name: 'Júlia Campos' },
  { role: 'project_member', name: 'Leonardo Lima' },
  { role: 'crm_agent', name: 'Natália Farias' },
  { role: 'crm_manager', name: 'Rodrigo Pinheiro' },
  { role: 'hr_manager', name: 'Sandra Melo' },
  { role: 'hr_reader', name: 'André Duarte' },
  { role: 'transport_dispatcher', name: 'Bárbara Azevedo' },
  { role: 'transport_receiver', name: 'César Freitas' },
  { role: 'risk_owner', name: 'Débora Garcia' },
  { role: 'risk_reviewer', name: 'Eduardo Dias' },
  { role: 'group_controller', name: 'Controle do grupo', branchId: 'horizonte-sp' },
  { role: 'budget_manager', name: 'Camila Freitas' },
  { role: 'budget_approver', name: 'Marcelo Duarte' },
  { role: 'asset_registrar', name: 'Lívia Torres' },
  { role: 'asset_manager', name: 'Roberto Silva' },
];

export const personas = branches.flatMap(branch => assignments.filter(assignment => !assignment.branchId || assignment.branchId === branch.id).map(assignment => ({
  ...assignment,
  id: `${branch.id}-${assignment.role}`,
  branchId: branch.id,
  branchName: branch.name,
  companyId: branch.companyId,
  companyName: companies.find(company => company.id === branch.companyId).name,
})));
