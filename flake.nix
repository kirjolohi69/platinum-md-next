{
  description = "Platinum-MD Next — record music to NetMD MiniDisc recorders from Linux";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
  };

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      pkg = pkgs.callPackage ./packaging/nix/package.nix { };
    in
    {
      packages.${system} = {
        platinum-md-next = pkg;
        default = pkg;
      };

      apps.${system}.default = {
        type = "app";
        program = "${pkg}/bin/platinum-md-next";
      };

      nixosModules = {
        platinum-md-next = { config, lib, pkgs, ... }:
          let
            cfg = config.programs.platinum-md-next;
          in
          {
            options.programs.platinum-md-next = {
              enable = lib.mkEnableOption "Platinum-MD Next and its NetMD USB udev rules";
              package = lib.mkOption {
                type = lib.types.package;
                default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
                description = "The Platinum-MD Next package to install.";
              };
            };

            config = lib.mkIf cfg.enable {
              environment.systemPackages = [ cfg.package ];
              services.udev.packages = [ cfg.package ];
            };
          };
        default = self.nixosModules.platinum-md-next;
      };
    };
}
