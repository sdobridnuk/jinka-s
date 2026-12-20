// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const requireProjectID = (projectID) => {
  if (typeof projectID !== 'string' || !projectID.trim()) {
    throw new Error('projectID is required; select a project in the client or pass projectID explicitly');
  }
  return projectID;
};

export const projectRegistry = (config) => {
  const projects = new Map(config.projects.map((project) => [project.ProjectID, Object.freeze({ ...project })]));
  return Object.freeze({
    list: () => [...projects.values()],
    register: (project) => {
      if (projects.has(project.ProjectID)) throw new Error(`Project already registered: ${project.ProjectID}`);
      projects.set(project.ProjectID, Object.freeze({ ...project }));
      return projects.get(project.ProjectID);
    },
    get: (id) => projects.get(id) ?? null,
    status: () => ({ EnabledProjects: [...projects.values()].filter((project) => project.Enabled).length })
  });
};
