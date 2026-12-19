//! TweedPlot's survey depth packages from LINZ's published depth models (LINZ Data Service,
//! Hydrographic & Maritime › Bathymetric Surfaces, CC BY 4.0): the `tweedplot-depthpack`
//! command, and the TweedsMarine data server, which runs the same steps itself (list the
//! models, export what's new or changed, build an edition).

pub mod build;
pub mod geotiff;
pub mod lds;
pub mod regions;
